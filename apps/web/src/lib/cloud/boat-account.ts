import { createHash, randomBytes } from "node:crypto";
import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { type AppKind, hashSecret, newSecret } from "../link.ts";
import { MACHINES, type MachineId } from "../plans.ts";
import { boatCall, boatProvider, CREDENTIAL_REFUSED, UNREACHABLE } from "./boat.ts";
import type { Cloud } from "./cloud.ts";
import { type Plan, type Provider, ProviderError } from "./provider.ts";
import { Refused } from "./refused.ts";
import { acceptTerms, CLOUD_TERMS, cloudTerms, requireTerms } from "./terms.ts";
import type { Vault } from "./vault.ts";

/// Your Boat (#260): a user's own Boat account, connected by API key or by
/// Boat's sign-in, as the host of their tasks' machines. The credential is
/// sealed in the Vault, bound to the user, and opened only to call Boat for
/// that user's machines: never shown back, logged or counted. The connection
/// is the user's, the same whichever org pays for a task's repo access.

export type BoatWay = "key" | "sign_in";
export type BrokenFor = "key_refused" | "sign_in_ended";

/// Boat as this deployment reaches it. `plan.image` is Wain's image as a Boat
/// share code, and empty where none is set, which refuses every start on a
/// Boat; `client` is Wain's OAuth app on Boat, and null where sign-in isn't
/// set up, which leaves the API key.
export type BoatSetup = {
  apiUrl: string;
  oauthUrl: string;
  plan: Plan;
  client: { id: string; secret: string } | null;
  background: (task: () => Promise<void>) => void;
  /// `BoatConfig.portUrl`, where a stand-in Boat moves it.
  portUrl?: string;
};

/// What Wain asks a sign-in for: reading the account, and making, waking,
/// stopping and deleting its own machines and hosting their serve port.
export const BOAT_SCOPES = [
  "account.read",
  "sandbox.read",
  "sandbox.create",
  "sandbox.resume",
  "sandbox.update",
  "sandbox.stop",
  "sandbox.delete-own",
  "host",
];

type Credential = { key: string } | { access: string; refresh: string };

type AccountRow = {
  userId: string;
  way: BoatWay;
  sealed: string;
  accessExpiresAt: Date | null;
  accountId: string;
  accountName: string;
  brokenFor: BrokenFor | null;
  checkedAt: Date;
  createdAt: Date;
};

const COLS = `"userId", way, sealed, "accessExpiresAt", "accountId", "accountName", "brokenFor", "checkedAt", "createdAt"`;

export const BROKEN: Record<BrokenFor, string> = {
  key_refused: "Boat refused the key. It may have been revoked.",
  sign_in_ended: "Your Boat sign-in ended.",
};
export const CANT_REACH = "Can't reach your Boat.";
const UNREACHABLE_LINE = "Couldn't reach Boat.";
/// Refresh a sign-in this long before its access token runs out.
const REFRESH_AHEAD = 2 * 60_000;
const MAX_KEY = 512;
const KEY = /^(boat|box)_[A-Za-z0-9_-]{8,}$/;

const bound = (userId: string) => `boat-account:${userId}`;

/// One anonymous count. Only closed values ever ride one: a way, a reason, a
/// size, a device. Never a key, a token, an account or who.
const count = (event: string, properties: Record<string, string>, headers: Headers = new Headers()) => void capture(event, properties, headers);

function setupOf(cloud: Cloud): BoatSetup {
  if (!cloud.boat) throw new Refused(404, "boat_unavailable", "Your Boat isn't available here.");
  return cloud.boat;
}

async function accountRow(userId: string): Promise<AccountRow | null> {
  const { rows } = await pool.query<AccountRow>(`select ${COLS} from boat_account where "userId" = $1`, [userId]);
  return rows[0] ?? null;
}

function open(vault: Vault, row: AccountRow): Credential | null {
  const plain = vault.open(row.sealed, bound(row.userId));
  if (plain === null) return null;
  try {
    return JSON.parse(plain) as Credential;
  } catch {
    return null;
  }
}

const bearerOf = (c: Credential) => ("key" in c ? c.key : c.access);

/// A Boat failure worded for the user. A refused credential is `refused`'s
/// line; a key or sign-in scoped too narrowly, an account Boat holds closed,
/// or several organizations to choose from each say so; Boat out of reach is
/// a 502 that changes nothing.
function worded(e: unknown, refused: string): unknown {
  if (e instanceof Refused || !(e instanceof ProviderError)) return e;
  if (e.code === CREDENTIAL_REFUSED) return new Refused(400, "key_refused", refused);
  if (e.code === UNREACHABLE) return new Refused(502, "boat_unreachable", UNREACHABLE_LINE);
  if (e.code === "api_key_action_forbidden" || e.code === "api_key_sandbox_forbidden") {
    return new Refused(400, "missing_scope", "That can't do all Wain needs on Boat: reading the account, its machines, and hosting a port.");
  }
  if (e.code === "org_required" || e.code === "ambiguous_org") {
    return new Refused(400, "org_required", "Boat can't tell which of your organizations to use. Allow one place only.");
  }
  console.error(`boat ${e.status} ${e.code}: ${e.message}`);
  return new Refused(502, "boat_unreachable", UNREACHABLE_LINE);
}

/// What Boat says of a credential: the account it belongs to. Reads the
/// account and lists Wain's own machines there, which every task needs and
/// which a credential limited too narrowly can't.
async function check(setup: BoatSetup, credential: string) {
  type Me = { user: { id: string; login?: string; displayName?: string; email?: string; accountStatus?: string } };
  const { user } = await boatCall<Me>(setup.apiUrl, credential, "GET", "/me");
  if (user.accountStatus && user.accountStatus !== "active") {
    throw new Refused(409, "account_unusable", `Your Boat account is ${user.accountStatus}.`);
  }
  await boatCall(setup.apiUrl, credential, "GET", `/sandboxes?${new URLSearchParams({ label: "wain=cloud", limit: "1" })}`);
  return { accountId: String(user.id), accountName: user.login || user.displayName || user.email || String(user.id) };
}

type TokenAnswer = { access_token: string; refresh_token: string; expires_in?: number; scope?: string };

/// One call to Boat's token or revoke endpoint, form-encoded with Wain's
/// client. A spent or revoked grant is `credential_refused`.
async function tokenCall(setup: BoatSetup, path: "token" | "revoke", form: Record<string, string>): Promise<TokenAnswer> {
  const client = setup.client!;
  const res = await fetch(`${setup.oauthUrl}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...form, client_id: client.id, client_secret: client.secret }),
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!res) throw new ProviderError(502, UNREACHABLE, UNREACHABLE_LINE);
  const json = await res.json().catch(() => ({}));
  if (res.ok) return json as TokenAnswer;
  if (json?.error === "invalid_grant") throw new ProviderError(401, CREDENTIAL_REFUSED, "invalid_grant");
  // Wain's own client refused is Wain's to fix, never the user's.
  console.error(`boat oauth ${path} ${res.status}: ${json?.error ?? res.statusText}`);
  throw new ProviderError(502, UNREACHABLE, UNREACHABLE_LINE);
}

/// Gives a sign-in's grant back to Boat, so no token of it outlives the
/// connection. Best effort: a failure is said and left.
function revokeGrant(setup: BoatSetup, credential: Credential | null) {
  if (!credential || !("refresh" in credential) || !setup.client) return;
  setup.background(() =>
    tokenCall(setup, "revoke", { token: credential.refresh }).then(
      () => undefined,
      (e) => console.error(`boat: sign-in not revoked: ${e instanceof Error ? e.message : e}`),
    ),
  );
}

/// Connecting a Boat asks once for the Wain Cloud terms (#260): refused as
/// `terms_not_accepted` until the user has accepted the current version, at
/// a checkout or here, or sends it as `terms` now.
const boatTerms = (userId: string, offered: unknown) => requireTerms(userId, offered, "Accept the Wain Cloud terms to connect your Boat.");

/// Saves the user's connection, replacing any, as checked a moment ago, and
/// the terms accepted with it where `terms` is the current version: both or
/// neither. A sign-in it replaces is revoked at Boat.
async function save(
  cloud: Cloud,
  userId: string,
  way: BoatWay,
  credential: Credential,
  account: { accountId: string; accountName: string },
  terms: unknown,
  expiresIn?: number,
) {
  const before = await accountRow(userId);
  const sealed = cloud.vault.seal(JSON.stringify(credential), bound(userId));
  const expires = expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;
  const db = await pool.connect();
  try {
    await db.query("begin");
    if (terms === CLOUD_TERMS) await acceptTerms(userId, "boat", db);
    await db.query(
      `insert into boat_account (id, "userId", way, sealed, "accessExpiresAt", "accountId", "accountName", "brokenFor", "checkedAt", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, null, now(), now(), now())
       on conflict ("userId") do update
         set way = excluded.way, sealed = excluded.sealed, "accessExpiresAt" = excluded."accessExpiresAt",
             "accountId" = excluded."accountId", "accountName" = excluded."accountName", "brokenFor" = null,
             "checkedAt" = now(), "createdAt" = now(), "updatedAt" = now()`,
      [crypto.randomUUID(), userId, way, sealed, expires, account.accountId, account.accountName],
    );
    await db.query("commit");
  } catch (e) {
    await db.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    db.release();
  }
  if (before && before.sealed !== sealed) revokeGrant(setupOf(cloud), open(cloud.vault, before));
}

/// Notes that Boat refused the credential sealed as `sealed`, unless the
/// user has connected again since.
async function markBroken(row: Pick<AccountRow, "userId" | "way" | "sealed">) {
  const reason: BrokenFor = row.way === "key" ? "key_refused" : "sign_in_ended";
  const { rowCount } = await pool.query(
    `update boat_account set "brokenFor" = $3, "checkedAt" = now(), "updatedAt" = now()
      where "userId" = $1 and sealed = $2 and "brokenFor" is null`,
    [row.userId, row.sealed, reason],
  );
  if (rowCount) count("cloud_boat_check_failed", { reason });
}

/// The user's connection with a credential to call Boat with, a sign-in
/// refreshed first where it runs out within two minutes. Read under the
/// row's lock while refreshing: Boat ends a sign-in whose refresh token is
/// used twice, so one refresh at a time. Null where there is none, or its
/// seal no longer opens.
async function credentialFor(cloud: Cloud, userId: string): Promise<{ row: AccountRow; credential: Credential } | null> {
  const row = await accountRow(userId);
  if (!row) return null;
  const credential = open(cloud.vault, row);
  if (!credential) {
    console.error(`boat ${userId}: a sealed connection would not open`);
    return null;
  }
  const due = "refresh" in credential && !row.brokenFor && (row.accessExpiresAt?.getTime() ?? 0) - Date.now() < REFRESH_AHEAD;
  if (!due) return { row, credential };
  const setup = setupOf(cloud);
  if (!setup.client) return { row, credential };
  const db = await pool.connect();
  try {
    await db.query("begin");
    const locked = (await db.query<AccountRow>(`select ${COLS} from boat_account where "userId" = $1 for update`, [userId])).rows[0];
    // Refreshed or replaced by another caller while this one waited.
    if (!locked || locked.sealed !== row.sealed) {
      await db.query("commit");
      return credentialFor(cloud, userId);
    }
    try {
      const t = await tokenCall(setup, "token", { grant_type: "refresh_token", refresh_token: (credential as { refresh: string }).refresh });
      const next: Credential = { access: t.access_token, refresh: t.refresh_token };
      const sealed = cloud.vault.seal(JSON.stringify(next), bound(userId));
      const expires = new Date(Date.now() + (t.expires_in ?? 3600) * 1000);
      await db.query(`update boat_account set sealed = $2, "accessExpiresAt" = $3, "updatedAt" = now() where "userId" = $1`, [userId, sealed, expires]);
      await db.query("commit");
      return { row: { ...locked, sealed, accessExpiresAt: expires }, credential: next };
    } catch (e) {
      if (!(e instanceof ProviderError && e.code === CREDENTIAL_REFUSED)) throw e;
      await db.query(`update boat_account set "brokenFor" = 'sign_in_ended', "checkedAt" = now(), "updatedAt" = now() where "userId" = $1`, [userId]);
      await db.query("commit");
      count("cloud_boat_check_failed", { reason: "sign_in_ended" });
      return { row: { ...locked, brokenFor: "sign_in_ended" }, credential };
    }
  } catch (e) {
    await db.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    db.release();
  }
}

/// Why the user's Boat can't be used, as a task shows it with Connect again.
const broken = (reason: BrokenFor) => new Refused(409, `boat_${reason}`, BROKEN[reason]);
const cantReach = () => new Refused(409, "boat_not_connected", CANT_REACH);

/// Boat's provider for `userId`'s connection, and the Boat account it is on.
/// Refused where there is none, Boat stopped taking it, or `accountId` names
/// a machine made on another account. A credential Boat refuses during a
/// call is noted on the connection then and there.
export async function boatConnection(cloud: Cloud, userId: string | null, accountId?: string | null): Promise<{ provider: Provider; accountId: string }> {
  const setup = setupOf(cloud);
  const got = userId ? await credentialFor(cloud, userId) : null;
  if (!got || (accountId && got.row.accountId !== accountId)) throw cantReach();
  if (got.row.brokenFor) throw broken(got.row.brokenFor);
  const { row } = got;
  const provider = boatProvider({
    apiUrl: setup.apiUrl,
    credential: bearerOf(got.credential),
    plan: setup.plan,
    background: setup.background,
    portUrl: setup.portUrl,
    onRefused: () => markBroken(row),
  });
  return { provider, accountId: row.accountId };
}

/// Boat's codes for a start or wake it refuses, counted as they are; any
/// other is counted as `other`, so nothing Boat writes rides a count.
const REFUSALS = new Set([
  "rate_limited",
  "limit_reached",
  "member_limit_reached",
  "trial_compute_limit_reached",
  "billing_required",
  "team_member_cap_reached",
  "trial_machine_class_not_allowed",
  "machine_class_plan_required",
  "no_ready_machine",
  "service_unavailable",
  "org_required",
  "ambiguous_org",
  "api_key_action_forbidden",
  "api_key_sandbox_forbidden",
]);

/// A Boat failure as a task shows it. Boat saying no to a start or wake is
/// `boat_refused` with Boat's own line, its code as `reason`, and Retry; a
/// refused credential is the connection's, which the provider has just
/// noted; Boat out of reach is a 502. Anything else passes as it is.
export async function boatRefusal(e: unknown, userId: string | null): Promise<unknown> {
  if (!(e instanceof ProviderError)) return e;
  if (e.code === CREDENTIAL_REFUSED) {
    const row = userId ? await accountRow(userId) : null;
    return row?.brokenFor ? broken(row.brokenFor) : cantReach();
  }
  if (e.code === UNREACHABLE) return new Refused(502, "boat_unreachable", UNREACHABLE_LINE);
  const status = e.status >= 400 && e.status < 500 ? e.status : 503;
  return new Refused(status, "boat_refused", e.message, { reason: REFUSALS.has(e.code) ? e.code : "other" });
}

/// The clients the app's server names a start by, folded to the apps' own kinds.
const DEVICE_KIND = new Map<string, AppKind>([
  ["desktop", "desktop"],
  ["cli", "cli"],
  ["iphone", "ios"],
  ["ipad", "ios"],
  ["android", "android"],
]);

/// The device a Boat start is counted by: the client the app's server names, so
/// a phone's start through a Mac counts as the phone, else the app the caller's
/// sign-in was issued to.
export const boatDevice = (sent: unknown, kind: AppKind | null): string =>
  (typeof sent === "string" && DEVICE_KIND.get(sent)) || kind || "unknown";

/// Counts a task started on the user's Boat, by size and device.
export function countBoatStart(size: string, device: string, headers?: Headers) {
  count("cloud_boat_task_started", { size, device }, headers);
}

/// Counts Boat saying no to a start or wake, by Boat's reason.
export function countBoatRefused(e: unknown, headers?: Headers) {
  if (e instanceof Refused && e.code === "boat_refused") count("cloud_boat_refused", { reason: String(e.details.reason) }, headers);
}

const BOAT_TASKS_WITH_MACHINES = `"userId" = $1 and host = 'boat'
  and (state <> 'deleted' or ("deletedFor" = 'left_on_boat' and "providerId" is not null))`;

/// Includes unsettled provider deletions when Remove asks what to do with the machines.
async function boatTasks(userId: string) {
  const { rows } = await pool.query<{ id: string; repo: string; title: string | null; state: string }>(
    `select id, slug as repo, title, state from cloud_machine where ${BOAT_TASKS_WITH_MACHINES} order by "createdAt"`,
    [userId],
  );
  return rows;
}

/// The Boat account `userId` connected, by name, for the website's return page.
export async function boatAccountName(userId: string): Promise<string | null> {
  return (await accountRow(userId))?.accountName ?? null;
}

/// How long Settings waits on Boat for its sizes before calling it unreachable.
const STATUS_WAIT = 8_000;

/// Cloud's sizes Boat would make for this account now, or null where Boat
/// didn't say.
async function boatSizes(provider: Provider): Promise<MachineId[] | null> {
  const offered = await provider.sizes().catch(() => null);
  if (!offered) return null;
  return MACHINES.filter((m) => offered.some((o) => o.vcpus === m.vcpu && o.memMiB === m.memoryGb * 1024)).map((m) => m.id);
}

/// Settings → Cloud → Your accounts → Boat: the connection as last checked,
/// with the tasks that have machines there, whether sign-in and tasks on a
/// Boat are set up here at all, and the Cloud terms in force with whether the
/// user accepted them, so a connect skips the terms step where they did.
/// `sizes` are the ones Boat offers now, of Cloud's three, or null where it
/// didn't say.
export async function boatStatus(cloud: Cloud, userId: string) {
  const setup = setupOf(cloud);
  const row = await accountRow(userId);
  const terms = await cloudTerms(userId);
  const base = { signIn: !!setup.client, available: !!setup.plan.image, terms };
  if (!row) return { ...base, boat: null };
  // Boat answering at all is what the size read tells; one that hangs reads
  // as unreachable rather than holding the row up for Boat's own timeout.
  const read = async () => {
    const conn = await boatConnection(cloud, userId).catch(() => null);
    return conn ? await boatSizes(conn.provider) : null;
  };
  const late = new Promise<null>((r) => setTimeout(() => r(null), STATUS_WAIT).unref());
  const sizes = row.brokenFor ? null : await Promise.race([read(), late]);
  // The size read can find the credential refused, which marks it.
  const now = (await accountRow(userId)) ?? row;
  return {
    ...base,
    boat: {
      way: now.way,
      account: { id: now.accountId, name: now.accountName },
      broken: now.brokenFor ? { reason: now.brokenFor, message: BROKEN[now.brokenFor] } : null,
      // Boat didn't answer just now: not broken, and nothing on the row changes.
      unreachable: !now.brokenFor && sizes === null,
      checkedAt: now.checkedAt,
      connectedAt: now.createdAt,
      sizes,
      tasks: await boatTasks(userId),
    },
  };
}

/// `{terms}`: accepts the current Cloud terms alone, for someone connected on
/// an earlier version, whose Boat kept working meanwhile. Refused as
/// `terms_not_accepted` where `terms` isn't the version in force.
export async function acceptBoatTerms(cloud: Cloud, userId: string, body: unknown) {
  const terms = (body as { terms?: unknown } | null)?.terms;
  if (terms !== CLOUD_TERMS) throw new Refused(400, "terms_not_accepted", "The Wain Cloud terms have changed. Read them again.", { terms: CLOUD_TERMS });
  await acceptTerms(userId, "boat");
  return boatStatus(cloud, userId);
}

/// `{key, terms?}`: connects the user's Boat by API key, replacing any
/// connection, once the terms step and Boat have taken it. A key Boat refuses
/// is never saved.
export async function saveBoatKey(cloud: Cloud, userId: string, body: unknown, headers?: Headers) {
  const setup = setupOf(cloud);
  const sent = (body ?? {}) as { key?: unknown; terms?: unknown };
  const key = typeof sent.key === "string" ? sent.key.trim() : "";
  // The line never repeats what was sent.
  if (key.length > MAX_KEY || !KEY.test(key)) throw new Refused(400, "invalid_key", "That isn't a Boat API key.");
  await boatTerms(userId, sent.terms);
  const account = await check(setup, key).catch((e) => {
    throw worded(e, "Boat refused the key. Check it and try again.");
  });
  await save(cloud, userId, "key", { key }, account, sent.terms);
  count("cloud_boat_connected", { way: "key" }, headers);
  return boatStatus(cloud, userId);
}

/// Test: asks Boat about the connection again. A credential Boat refuses
/// marks the connection broken; Boat out of reach is said and changes
/// nothing. An ended sign-in stays ended: only signing in again mends it.
export async function testBoat(cloud: Cloud, userId: string) {
  const setup = setupOf(cloud);
  const got = await credentialFor(cloud, userId);
  if (!got) throw new Refused(404, "boat_not_connected", "Connect your Boat first.");
  if (got.row.brokenFor === "sign_in_ended") return boatStatus(cloud, userId);
  try {
    const account = await check(setup, bearerOf(got.credential));
    await pool.query(
      `update boat_account set "brokenFor" = null, "accountName" = $3, "checkedAt" = now(), "updatedAt" = now()
        where "userId" = $1 and sealed = $2`,
      [userId, got.row.sealed, account.accountName],
    );
  } catch (e) {
    if (!(e instanceof ProviderError && e.code === CREDENTIAL_REFUSED)) throw worded(e, BROKEN.key_refused);
    await markBroken(got.row);
  }
  return boatStatus(cloud, userId);
}

/// `{machines}`: removes the user's connection. Where tasks still have
/// machines on their Boat it is refused with them listed, until `machines`
/// says `delete` (each machine deleted first; a failure keeps the
/// connection, for another go) or `keep` (left on Boat, billed by Boat, the
/// tasks unreachable until the same account is connected again).
export async function removeBoat(cloud: Cloud, userId: string, body: unknown, headers?: Headers) {
  const setup = setupOf(cloud);
  const row = await accountRow(userId);
  if (!row) return { boat: null };
  const tasks = await boatTasks(userId);
  const choice = (body as { machines?: unknown } | null)?.machines;
  if (tasks.length && choice !== "delete" && choice !== "keep") {
    const n = tasks.length;
    throw new Refused(409, "has_tasks", `${n} ${n === 1 ? "task has its machine" : "tasks have machines"} on your Boat.`, { tasks });
  }
  if (tasks.length && choice === "delete") {
    const left = await dropBoatMachines(cloud, userId);
    if (left.length) {
      throw new Refused(502, "boat_unreachable", "Couldn't delete every machine on your Boat. Try again.", { tasks: left });
    }
  }
  // What is deleted is what is given back: a refresh meanwhile changed the seal.
  const { rows: gone } = await pool.query<AccountRow>(`delete from boat_account where "userId" = $1 returning ${COLS}`, [userId]);
  if (gone[0]) revokeGrant(setup, open(cloud.vault, gone[0]));
  count("cloud_boat_removed", { machines: tasks.length ? (choice as string) : "none" }, headers);
  return { boat: null };
}

/// Remove's "Delete their machines": every machine on the user's Boat
/// deleted there and its task marked deleted. Answers the tasks whose machine
/// Boat didn't delete. One made on another Boat account is out of reach and
/// left as it is, its task unreachable.
async function dropBoatMachines(cloud: Cloud, userId: string) {
  const conn = await boatConnection(cloud, userId);
  const { rows } = await pool.query<{ id: string; repo: string; title: string | null; providerId: string | null; boatAccountId: string | null; revision: string; claimed: boolean }>(
    `select id, slug as repo, title, "providerId", "boatAccountId", xmin::text as revision, retirement is not null as claimed from cloud_machine
      where ${BOAT_TASKS_WITH_MACHINES} order by "createdAt"`,
    [userId],
  );
  const left: { id: string; repo: string; title: string | null }[] = [];
  for (const r of rows) {
    if (r.boatAccountId && r.boatAccountId !== conn.accountId) continue;
    try {
      const result = !r.claimed && r.providerId && await conn.provider.lookup(r.providerId);
      if (!result || result.kind === "unverified") {
        left.push({ id: r.id, repo: r.repo, title: r.title });
        continue;
      }
      if (result.kind === "managed") await conn.provider.delete(result.machine);
      const { rowCount } = await pool.query(
        `update cloud_machine set state = 'deleted', "providerId" = null, "deletedFor" = null, "updatedAt" = now()
          where id = $1 and xmin::text = $2 and retirement is null`,
        [r.id, r.revision],
      );
      if (!rowCount) left.push({ id: r.id, repo: r.repo, title: r.title });
    } catch (e) {
      console.error(`cloud ${r.id}: not deleted on Boat:`, e);
      left.push({ id: r.id, repo: r.repo, title: r.title });
    }
  }
  return left;
}

/// The site's own sign-in is Boat's return: each piece of a connect lands on
/// `/cloud/boat?boat=…`, as codes, never as text.
export type Outcome = { boat: "connected" } | { boat: "cancelled" } | { boat: "failed"; reason: string };

const STATE_PREFIX = "boat-connect:";
const STATE_LIFE_SECS = 10 * 60;
const failed = (reason: string): Outcome => ({ boat: "failed", reason });

/// `{terms?}`: Sign in with Boat, from the app, once past the terms step: a
/// one-time state naming the user, kept by hash in Better Auth's
/// `verification` table with its PKCE verifier and the terms sent, and the
/// site's page that sends the browser on to Boat. The browser must be signed
/// in to the site as the same user, so a link someone else started connects
/// nobody's Boat to the wrong Wain account.
export async function boatConnectUrl(cloud: Cloud, userId: string, origin: string, body?: unknown) {
  const setup = setupOf(cloud);
  if (!setup.client) throw new Refused(404, "sign_in_unavailable", "Sign-in with Boat isn't set up yet. Use an API key.");
  const terms = (body as { terms?: unknown } | null)?.terms;
  await boatTerms(userId, terms);
  const state = newSecret("wbs_");
  const verifier = randomBytes(48).toString("base64url");
  const pending: Pending = { userId, verifier, redirect: `${origin}/api/cloud/boat/callback`, terms: typeof terms === "string" ? terms : null };
  await pool.query(
    `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     values ($1, $2, $3, now() + make_interval(secs => $4), now(), now())`,
    [crypto.randomUUID(), STATE_PREFIX + hashSecret(state), JSON.stringify(pending), STATE_LIFE_SECS],
  );
  return { url: `${origin}/api/cloud/boat/start?${new URLSearchParams({ state })}` };
}

/// `terms` is what the app sent at the start, checked again at the return:
/// the version can move in between.
type Pending = { userId: string; verifier: string; redirect: string; terms?: string | null };

/// Where the site sends a browser carrying `state`: Boat's sign-in, once the
/// state is live and the site's session is the user who started it. A state
/// another user started is spent here, unused.
export async function boatAuthorize(cloud: Cloud, state: string, sessionUser: string): Promise<{ url: string } | Outcome> {
  const setup = setupOf(cloud);
  if (!setup.client) return failed("sign_in_unavailable");
  const { rows } = await pool.query<{ value: string }>(`select value from verification where identifier = $1 and "expiresAt" > now()`, [
    STATE_PREFIX + hashSecret(state),
  ]);
  if (!rows[0]) return failed("expired");
  const pending = JSON.parse(rows[0].value) as Pending;
  if (pending.userId !== sessionUser) {
    await pool.query(`delete from verification where identifier = $1`, [STATE_PREFIX + hashSecret(state)]);
    return failed("wrong_account");
  }
  const query = new URLSearchParams({
    response_type: "code",
    client_id: setup.client.id,
    redirect_uri: pending.redirect,
    scope: BOAT_SCOPES.join(" "),
    state,
    code_challenge: createHash("sha256").update(pending.verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  return { url: `${setup.oauthUrl}/authorize?${query}` };
}

/// Boat's return: claims the state once, checks the site's session is still
/// its user and the terms step still passes, trades the code for a sign-in,
/// and saves it once Boat shows the scopes and account work. Every way it
/// ends is an outcome, never a throw, since the state is spent and the
/// browser must land somewhere that says so.
export async function boatCallback(cloud: Cloud, query: URLSearchParams, sessionUser: string, headers?: Headers): Promise<Outcome> {
  const setup = setupOf(cloud);
  const state = query.get("state") ?? "";
  const { rows } = await pool.query<{ value: string; live: boolean }>(
    `delete from verification where identifier = $1 returning value, "expiresAt" > now() as live`,
    [STATE_PREFIX + hashSecret(state)],
  );
  if (!state || !rows[0]?.live) return failed("expired");
  const pending = JSON.parse(rows[0].value) as Pending;
  if (pending.userId !== sessionUser) return failed("wrong_account");
  if (!setup.client) return failed("sign_in_unavailable");
  if (query.get("error") === "access_denied") return { boat: "cancelled" };
  const code = query.get("code");
  if (query.get("error") || !code) return failed("boat_refused");
  // Before the code is traded, so a refusal leaves no grant on Boat.
  try {
    await boatTerms(pending.userId, pending.terms);
  } catch (e) {
    if (e instanceof Refused) return failed(e.code);
    throw e;
  }
  let credential: Credential | null = null;
  try {
    const t = await tokenCall(setup, "token", { grant_type: "authorization_code", code, redirect_uri: pending.redirect, code_verifier: pending.verifier });
    credential = { access: t.access_token, refresh: t.refresh_token };
    // The person can untick scopes on Boat's page; without these a task can't run.
    const granted = new Set((t.scope ?? "").split(" "));
    if (BOAT_SCOPES.some((s) => !granted.has(s))) {
      revokeGrant(setup, credential);
      return failed("missing_scope");
    }
    const account = await check(setup, credential.access);
    await save(cloud, pending.userId, "sign_in", credential, account, pending.terms, t.expires_in ?? 3600);
    count("cloud_boat_connected", { way: "sign_in" }, headers);
    return { boat: "connected" };
  } catch (e) {
    revokeGrant(setup, credential);
    const w = worded(e, "");
    if (w instanceof Refused) return failed(w.code === "key_refused" ? "boat_refused" : w.code);
    throw e;
  }
}

