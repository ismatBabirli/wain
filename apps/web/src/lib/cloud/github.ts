import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { capture } from "../capture";
import { appConfigured, canPush, GitHubError, type Installation, installationFor, mintToken, ownerInstallation, repoInfo, revoke } from "./github-app";

/// Repo access for Wain Cloud machines (#254). At create a machine is bound
/// to one user and one repo, and gets a signed grant naming both; afterwards
/// it trades that grant for an hour-long installation token on that repo
/// alone. Nothing here knows the machine provider: whether a machine still
/// lives is asked of the caller, by the grant's nonce.

/// `owner/name` as GitHub spells them. The slug lands in a URL path and the
/// name in a token request, so nothing else gets through.
const SLUG = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
export const isSlug = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 140 && SLUG.test(s) && !/\/\.\.?$/.test(s);

/// What a grant says. `r` is the repo's GitHub id, which every mint goes by;
/// `s`, its name at create, is only for messages. `g` is the GitHub account
/// the user had linked then, checked again on every mint. `n` names the
/// machine to the provider, so a deleted machine's grant stops working.
export type Grant = { v: 1; u: string; g: number; i: number; r: number; s: string; n: string };

const PREFIX = "wgg1";

/// The key grants are signed with, derived from `WAIN_CLOUD_SECRET`. Never
/// stored: rotating the secret ends every grant out there.
export const grantKey = (secret: string) => createHmac("sha256", secret).update("github-grant").digest("hex");

/// Why a machine gets no token, for the task's one line and its count.
/// `not_installed` comes at create alone, and on a bot's machine for any repo
/// the app can't see; `app_removed` covers an uninstalled or suspended app
/// and a repo taken out of its list; `not_held` is a bot's ask for a repo of
/// an owner its org doesn't hold.
export type Refusal = "unlinked" | "not_installed" | "no_push" | "app_removed" | "machine_gone" | "not_held";

/// The repo is refused for a reason the user can act on, worded for them.
export class RepoRefused extends Error {
  readonly reason: Refusal;
  readonly repo: string;
  constructor(reason: Refusal, repo: string, message: string) {
    super(message);
    this.reason = reason;
    this.repo = repo;
  }
}

function signGrant(grant: Grant, key: string) {
  const body = Buffer.from(JSON.stringify(grant)).toString("base64url");
  const mac = createHmac("sha256", key).update(`${PREFIX}.${body}`).digest("base64url");
  return `${PREFIX}.${body}.${mac}`;
}

/// The grant a machine presents, or null for anything not signed with `key`.
export function readGrant(text: string, key: string): Grant | null {
  const [prefix, body, mac, extra] = text.split(".");
  if (prefix !== PREFIX || !body || !mac || extra !== undefined) return null;
  const want = createHmac("sha256", key).update(`${PREFIX}.${body}`).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  let g: Grant;
  try {
    g = JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
  const int = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;
  return g?.v === 1 && typeof g.u === "string" && int(g.g) && int(g.i) && int(g.r) && isSlug(g.s) && typeof g.n === "string"
    ? g
    : null;
}

/// The GitHub accounts `userId` has linked to Wain, oldest first: Better
/// Auth's own `account` rows, from GitHub sign-in or a linked account.
export async function linkedGitHub(userId: string): Promise<number[]> {
  // Loaded here, so a caller's tests run without Postgres until a repo binds.
  const { pool } = await import("../db");
  const { rows } = await pool.query<{ accountId: string }>(
    `select "accountId" from "account" where "userId" = $1 and "providerId" = 'github' order by "createdAt"`,
    [userId],
  );
  return rows.map((r) => Number(r.accountId)).filter((id) => Number.isSafeInteger(id) && id > 0);
}

/// The picker's ask where no org of the user's holds a repo's owner.
export const connectLine = (owner: string) => `Connect ${owner}'s GitHub to use Cloud.`;

/// An owner's install that leaves the repo out of its chosen ones.
export const leftOutLine = (owner: string, name: string) =>
  `The Wain GitHub App on ${owner} doesn't include ${name}. Add it to the app's repositories on GitHub.`;

/// What's missing where no install of the app reaches `slug` (#339). Never
/// "connect" an owner whose install is already there, which changes nothing:
/// the repo moved away from it, or its install leaves the repo out.
export async function unreachedLine(slug: string, moved: boolean): Promise<string> {
  const [owner, name] = slug.split("/");
  if (moved) return `${name} moved to another GitHub owner that Wain Cloud can't reach yet. Connect that owner's GitHub to use Cloud.`;
  const there = await ownerInstallation(owner);
  if (!there) return connectLine(owner);
  return there.selection === "selected"
    ? leftOutLine(there.account.login, name)
    : `${there.account.login} has no repository called ${name} on GitHub.`;
}

const leftOut = (found: Installation, slug: string) =>
  new RepoRefused("not_installed", slug, leftOutLine(found.account.login, slug.split("/")[1]));

/// `slug`'s repo as GitHub names it today, read with a metadata token over
/// the whole install `found`: one scoped by name misses a renamed repo, which
/// answers to its old name only through GitHub's redirect. Proves nothing
/// about the install covering it, since any token reads a public repo; a
/// token minted on its id does that.
async function lookUp(found: Installation, slug: string) {
  const look = await mintToken(found.id, null, { metadata: "read" });
  try {
    return await repoInfo(look.token, slug);
  } catch (e) {
    throw e instanceof GitHubError && e.status === 404 ? leftOut(found, slug) : e;
  } finally {
    await revoke(look.token);
  }
}

/// The repo as GitHub names it today, by its id, which outlives a rename.
export type RepoRef = { id: number; fullName: string; defaultBranch: string };

/// Checks `userId` may work on `slug` on Cloud: the Wain GitHub App is on the
/// repo and the GitHub account they linked can push to it. Answers the
/// installation, the GitHub owner it is on (`ownerId`, as `org_github_account`
/// keys it), that account, and the repo. Refused, worded for them, otherwise.
export async function repoAccess(userId: string, slug: string) {
  if (!appConfigured()) throw new Error("repoAccess called with no GitHub App configured");
  const [githubId] = await linkedGitHub(userId);
  if (!githubId) throw new RepoRefused("unlinked", slug, "Link GitHub to your Wain account to run tasks on Cloud.");
  const found = await installationFor(slug);
  if (!found) throw new RepoRefused("not_installed", slug, `The Wain GitHub App isn't installed on ${slug}.`);
  const installation = found.id;
  const repo = await lookUp(found, slug);
  // Metadata alone, on that repo alone: GitHub refuses it where the install
  // leaves the repo out, and it only reads who may push.
  const look = await mintToken(installation, { id: repo.id }, { metadata: "read" }).catch((e) => {
    throw e instanceof GitHubError && (e.status === 404 || e.status === 422) ? leftOut(found, slug) : e;
  });
  try {
    const { login, push } = await canPush(look.token, repo.full_name, githubId);
    if (!push) throw new RepoRefused("no_push", repo.full_name, `${login} can't push to ${repo.full_name}.`);
    const ref: RepoRef = { id: repo.id, fullName: repo.full_name, defaultBranch: repo.default_branch };
    return { installation, ownerId: found.account.id, githubId, login, repo: ref };
  } finally {
    await revoke(look.token);
  }
}

/// Whom a machine's commits name: the user's GitHub account, by its noreply address.
export const authorFor = (githubId: number, login: string) => ({ name: login, email: `${githubId}+${login}@users.noreply.github.com` });

/// Checks `userId` may run `slug` on Cloud and makes the machine's grant.
/// The answer's `nonce` must be put on the machine where `alive` can find it,
/// and `grant` and `author` into its `cloud.json`.
export async function bind(userId: string, slug: string, key: string) {
  const { installation, githubId, login, repo } = await repoAccess(userId, slug);
  const nonce = randomBytes(12).toString("hex");
  const grant: Grant = { v: 1, u: userId, g: githubId, i: installation, r: repo.id, s: repo.fullName, n: nonce };
  // Commits on the machine are the user's; pushes and PRs are the app's.
  return { nonce, grant: signGrant(grant, key), author: authorFor(githubId, login), repo };
}

const lost = (reason: Refusal, repo: string, why: string) => new RepoRefused(reason, repo, `Lost access to ${repo}: ${why}`);

/// Whether the grant's machine is starting or running.
export type Alive = (grant: Grant) => Promise<boolean>;

/// An hour-long token for the grant's one repo. Checked afresh each time, so
/// a deleted machine, an unlinked GitHub account, lost push access or an app
/// taken off the repo all stop the next mint.
export async function mint(grant: Grant, alive: Alive) {
  const owner = grant.s.split("/")[0];
  if (!(await alive(grant))) throw lost("machine_gone", grant.s, "this machine is no longer part of Wain Cloud.");
  if (!(await linkedGitHub(grant.u)).includes(grant.g)) {
    throw lost("unlinked", grant.s, "your GitHub account is no longer linked.");
  }
  let minted;
  try {
    minted = await mintToken(grant.i, { id: grant.r });
  } catch (e) {
    // 404: uninstalled. 403: suspended. 422: the repo left its list.
    if (e instanceof GitHubError && [403, 404, 422].includes(e.status)) {
      throw lost("app_removed", grant.s, `the Wain GitHub App was removed from ${owner}.`);
    }
    throw e;
  }
  try {
    const repo = await repoInfo(minted.token, grant.r);
    const { push } = await canPush(minted.token, repo.full_name, grant.g);
    if (!push) throw lost("no_push", repo.full_name, "you can't push to it any more.");
    return { token: minted.token, expiresAt: Math.floor(Date.parse(minted.expiresAt) / 1000), repo: repo.full_name };
  } catch (e) {
    await revoke(minted.token);
    throw e;
  }
}

/// What a bot's own machine is, for [`mintForRepo`].
export type BotMachine = { id: string; userId: string | null; organizationId: string; state: string };

/// An hour-long token on one repo for a bot's own machine (#258), which has
/// no one repo: any repo of a GitHub owner the bot's org holds, that the
/// bot's starter can push to. Asked per repo and checked afresh each time,
/// as a task's grant is, so an owner disconnected from the org, a starter who
/// left it, an unlinked account or lost push access stops the next one. Each
/// refusal is worded for the bot to tell the user.
export async function mintForRepo(bot: BotMachine, slug: string) {
  if (bot.state !== "awake" || !bot.userId) throw lost("machine_gone", slug, "this machine is no longer part of Wain Cloud.");
  const [githubId] = await linkedGitHub(bot.userId);
  if (!githubId) throw new RepoRefused("unlinked", slug, "Link GitHub to your Wain account to work in repos on Cloud.");
  const installation = await installationFor(slug);
  if (!installation) throw new RepoRefused("not_installed", slug, `The Wain GitHub App isn't installed on ${slug}.`);
  // As GitHub names the owner today: a moved repo's `owner/` is its old one.
  const owner = installation.account.login;
  const { pool } = await import("../db");
  const { rows } = await pool.query<{ name: string; held: boolean; member: boolean }>(
    `select o.name,
            exists (select 1 from org_github_account g where g."organizationId" = o.id and g."githubAccountId" = $2) as held,
            exists (select 1 from member m where m."organizationId" = o.id and m."userId" = $3) as member
       from organization o where o.id = $1`,
    [bot.organizationId, installation.account.id, bot.userId],
  );
  const org = rows[0];
  if (!org?.member) throw lost("machine_gone", slug, "you're no longer in the organization this bot's machine belongs to.");
  if (!org.held) {
    throw new RepoRefused(
      "not_held",
      slug,
      `${owner} isn't one of ${org.name}'s GitHub accounts on Wain Cloud, so this bot can't reach ${slug}. An owner or admin of ${org.name} can connect it in Settings → Cloud.`,
    );
  }
  // 403: suspended. 404 or 422 on the mint: the install leaves the repo out.
  const refusing = (e: unknown) => {
    if (e instanceof GitHubError && e.status === 403) return lost("app_removed", slug, `the Wain GitHub App was removed from ${owner}.`);
    if (e instanceof GitHubError && [404, 422].includes(e.status)) return leftOut(installation, slug);
    return e;
  };
  const repo = await lookUp(installation, slug).catch((e) => {
    throw refusing(e);
  });
  // By id, which a rename can't move.
  const minted = await mintToken(installation.id, { id: repo.id }).catch((e) => {
    throw refusing(e);
  });
  try {
    const { login, push } = await canPush(minted.token, repo.full_name, githubId);
    if (!push) throw new RepoRefused("no_push", repo.full_name, `${login} can't push to ${repo.full_name}.`);
    return { token: minted.token, expiresAt: Math.floor(Date.parse(minted.expiresAt) / 1000), repo: repo.full_name };
  } catch (e) {
    await revoke(minted.token);
    throw e;
  }
}

/// A refusal as the machine and the app read it: 409 with the reason and the
/// sentence to show, or 502 where GitHub itself failed. Null for anything else.
export function refusalResponse(e: unknown): Response | null {
  if (e instanceof RepoRefused) {
    return Response.json({ error: "github", reason: e.reason, repo: e.repo, message: e.message }, { status: 409 });
  }
  if (e instanceof GitHubError) {
    console.error(`github ${e.status}: ${e.message}`);
    return Response.json({ error: "github_unavailable", message: e.message }, { status: 502 });
  }
  return null;
}

/// Machines whose lost access was counted, by grant nonce. Git asks again on
/// every run, so this counts a task's line once per reason, as the machine
/// shows it, and a good mint clears it. shortcut: per process and capped, so a
/// site restart may count a machine twice; fine for a count.
const lostCounted = new Map<string, Refusal>();
export function lostOnce(nonce: string, reason: Refusal | null): boolean {
  const was = lostCounted.get(nonce);
  lostCounted.delete(nonce);
  if (reason === null) return false;
  lostCounted.set(nonce, reason);
  if (lostCounted.size > 1000) lostCounted.delete(lostCounted.keys().next().value!);
  return was !== reason;
}

function bearer(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}

/// `POST /api/cloud/github/token`: trades a machine's grant for a token on
/// its one repo. `alive` answers whether the machine tagged with a nonce is
/// starting or running; a stopped or deleted one's grant is dead.
export async function githubToken(req: Request, { key, alive }: { key: string; alive: Alive }) {
  const grant = readGrant(bearer(req), key);
  if (!grant) return Response.json({ error: "unauthorized" }, { status: 401 });
  try {
    const minted = await mint(grant, alive);
    lostOnce(grant.n, null);
    return Response.json(minted);
  } catch (e) {
    if (e instanceof RepoRefused && lostOnce(grant.n, e.reason)) {
      void capture("cloud_github_lost", { reason: e.reason }, req.headers);
    }
    const res = refusalResponse(e);
    if (res) return res;
    throw e;
  }
}
