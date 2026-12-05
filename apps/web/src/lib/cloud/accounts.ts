import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import type { Row } from "./cloud.ts";
import { taskEnv } from "./projects.ts";
import { Refused } from "./refused.ts";
import type { Vault } from "./vault.ts";

/// Your accounts on Wain Cloud (#257): how the agents on a user's Cloud
/// machines sign in. Two ways, per model provider. An API key the user brings,
/// sealed in Wain's Vault and handed to the machines they start, which hold it
/// in memory alone. Or the agent's own sign-in, run on each machine by the
/// user and kept on that machine's disk alone. A subscription sign-in, its
/// code or its token never reach the site, by any route. Keys are the user's,
/// not an org's: the same on every org's machines they start, and no other
/// member's.

export type ProviderId = "anthropic" | "openai";
export type Way = "key" | "machine";

type Provider = {
  id: ProviderId;
  name: string;
  /// The agent its key and sign-in serve, as a harness id and as a card names it.
  agent: string;
  agentName: string;
  /// The variable its agents read the key from: what a machine is handed.
  env: string;
  fits(key: string): boolean;
};

const PROVIDERS: Provider[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    agent: "claude_code",
    agentName: "Claude",
    env: "ANTHROPIC_API_KEY",
    fits: (k) => /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(k),
  },
  {
    id: "openai",
    name: "OpenAI",
    agent: "codex",
    agentName: "Codex",
    env: "OPENAI_API_KEY",
    fits: (k) => /^sk-[A-Za-z0-9_-]{20,}$/.test(k) && !k.startsWith("sk-ant-"),
  },
];

const MAX_KEY = 512;

/// One provider as Settings shows it: its key by last four alone, and which
/// way Cloud tasks sign its agent in. A key switched off still shows, so it
/// can be switched back on.
export type AccountView = {
  provider: ProviderId;
  name: string;
  agent: string;
  agentName: string;
  key: { last4: string; addedAt: Date } | null;
  way: Way;
};

type KeyRow = { provider: string; sealed: string; last4: string; useOnCloud: boolean; updatedAt: Date };

function known(id: unknown): Provider {
  const p = PROVIDERS.find((p) => p.id === id);
  if (!p) throw new Refused(404, "unknown_provider", "Wain Cloud takes no API key for that.");
  return p;
}

/// Sealed in beside each key, so a sealed key moved to another row opens nothing.
const bound = (userId: string, p: Provider) => `agent-key:${userId}:${p.id}`;

const view = (p: Provider, r?: KeyRow): AccountView => ({
  provider: p.id,
  name: p.name,
  agent: p.agent,
  agentName: p.agentName,
  key: r ? { last4: r.last4, addedAt: r.updatedAt } : null,
  way: r?.useOnCloud ? "key" : "machine",
});

async function keyRows(userId: string): Promise<KeyRow[]> {
  const { rows } = await pool.query<KeyRow>(`select provider, sealed, last4, "useOnCloud", "updatedAt" from agent_key where "userId" = $1`, [
    userId,
  ]);
  return rows;
}

/// One anonymous count. Only closed values ever ride one: a provider id, a
/// way, an action. Never a key, a code, a token, or who.
const count = (event: string, properties: Record<string, string>, headers: Headers = new Headers()) => void capture(event, properties, headers);

export async function listAccounts(userId: string) {
  const rows = await keyRows(userId);
  return { accounts: PROVIDERS.map((p) => view(p, rows.find((r) => r.provider === p.id))) };
}

/// Adds or replaces the user's key for `provider` from `{key}`, and makes it
/// the way their Cloud tasks sign in, which is what adding one asks for.
export async function saveKey(vault: Vault, userId: string, provider: unknown, body: unknown, headers?: Headers) {
  const p = known(provider);
  const raw = (body as { key?: unknown } | null)?.key;
  const key = typeof raw === "string" ? raw.trim() : "";
  // The line never repeats what was sent: a key pasted into the wrong field is still a key.
  if (key.length > MAX_KEY || !p.fits(key)) throw new Refused(400, "invalid_key", `That isn't an ${p.name} API key.`);
  // xmax is 0 on a row this statement inserted, and set on one it updated.
  const { rows } = await pool.query<KeyRow & { added: boolean }>(
    `insert into agent_key (id, "userId", provider, sealed, last4, "useOnCloud", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, true, now(), now())
     on conflict ("userId", provider) do update
       set sealed = excluded.sealed, last4 = excluded.last4, "useOnCloud" = true, "updatedAt" = now()
     returning provider, sealed, last4, "useOnCloud", "updatedAt", (xmax = 0) as added`,
    [crypto.randomUUID(), userId, p.id, vault.seal(key, bound(userId, p)), key.slice(-4)],
  );
  count("cloud_api_key", { provider: p.id, action: rows[0].added ? "added" : "replaced" }, headers);
  return { account: view(p, rows[0]) };
}

/// Sets which way the user's Cloud tasks sign `provider`'s agent in, from
/// `{way}`. A key needs one saved; signing in on each machine keeps the key.
export async function setWay(userId: string, provider: unknown, body: unknown) {
  const p = known(provider);
  const way = (body as { way?: unknown } | null)?.way;
  if (way !== "key" && way !== "machine") throw new Refused(400, "invalid_way", "That isn't a way to sign in.");
  const { rows } = await pool.query<KeyRow>(
    `update agent_key set "useOnCloud" = $3 where "userId" = $1 and provider = $2
     returning provider, sealed, last4, "useOnCloud", "updatedAt"`,
    [userId, p.id, way === "key"],
  );
  if (!rows.length && way === "key") throw new Refused(409, "no_key", `Add an ${p.name} API key first.`);
  return { account: view(p, rows[0]) };
}

/// Deletes the user's key for `provider`. A machine holding it keeps it until
/// it next asks, within minutes; their next Cloud task signs in on the machine.
export async function removeKey(userId: string, provider: unknown, headers?: Headers) {
  const p = known(provider);
  const { rowCount } = await pool.query(`delete from agent_key where "userId" = $1 and provider = $2`, [userId, p.id]);
  if (rowCount) count("cloud_api_key", { provider: p.id, action: "removed" }, headers);
  return { account: view(p) };
}

/// How a new Cloud task's `agent` (a harness id) will sign in for `userId`,
/// and the line the start shows where they'll sign in on the machine. Null
/// for an agent no key here serves, which signs in its own way.
export async function signInFor(userId: string, agent: unknown) {
  const p = PROVIDERS.find((p) => p.agent === agent);
  if (!p) return null;
  const { rows } = await pool.query(`select 1 from agent_key where "userId" = $1 and provider = $2 and "useOnCloud"`, [userId, p.id]);
  const way: Way = rows.length ? "key" : "machine";
  return {
    agent: p.agent,
    provider: p.id,
    way,
    ...(way === "machine" && { message: `You'll sign in to ${p.agentName} on this machine.` }),
  };
}

/// Counts a task started on the user's key, which is that agent signed in by key.
export function countKeySignIn(signIn: { provider: ProviderId; way: Way } | null, headers?: Headers) {
  if (signIn?.way === "key") count("cloud_sign_in", { provider: signIn.provider, way: "key" }, headers);
}

/// The env a machine's agents take the starter's keys from: every key they
/// have switched on, opened. `project` is the env its Cloud project sets on
/// every task (#259), which the machine puts beside them. Only an awake
/// machine whose starter is still in its org gets any, so a paused, saved or
/// deleted task's machine, or a leaver's, is handed nothing.
export async function machineKeys(vault: Vault, row: Row): Promise<{ env: Record<string, string>; project: Record<string, string> }> {
  const none = { env: {}, project: {} };
  if (row.state !== "awake" || !row.userId) return none;
  const member = await pool.query(`select 1 from member where "organizationId" = $1 and "userId" = $2`, [row.organizationId, row.userId]);
  if (!member.rowCount) return none;
  const env: Record<string, string> = {};
  for (const r of await keyRows(row.userId)) {
    const p = PROVIDERS.find((p) => p.id === r.provider);
    if (!p || !r.useOnCloud) continue;
    const key = vault.open(r.sealed, bound(row.userId, p));
    // Sealed under a key no longer in env: the user adds it again.
    if (key === null) console.error(`cloud ${row.id}: a sealed ${p.id} key would not open`);
    else env[p.env] = key;
  }
  // A bot's machine has no one repo, so no project's env.
  return { env, project: row.kind === "bot" ? {} : await taskEnv(vault, row.organizationId, row.repoId, row.slug) };
}

/// A machine saying how its agent's own sign-in ended, `{agent, outcome}`,
/// `outcome` being `signed_in` or `declined`: counted, nothing kept. The
/// machine sends no part of the sign-in itself.
export function signInReport(body: Record<string, unknown>) {
  const p = PROVIDERS.find((p) => p.agent === body.agent);
  if (!p) throw new Refused(400, "unknown_agent", "Wain Cloud counts no sign-in for that agent.");
  if (body.outcome === "signed_in") count("cloud_sign_in", { provider: p.id, way: "machine" });
  else if (body.outcome === "declined") count("cloud_sign_in_declined", { provider: p.id });
  else throw new Refused(400, "invalid_outcome", "That isn't how a sign-in ends.");
}
