import { pool } from "../db";
import { hashSecret, newSecret } from "../link";
import {
  appPage,
  GitHubError,
  type Installation,
  installation,
  installationRepos,
  isOrgAdmin,
  ownerInstallation,
} from "./github-app";
import { linkedGitHub } from "./github";
import type { SetupOwner } from "./github-setup";

/// Which GitHub owners a Wain org holds (#254), and the one writer of
/// `github_installation` and `org_github_account`. A repo under a held owner
/// runs its Cloud tasks in that org, so each link is proved per org: the user
/// manages the Wain org, and on GitHub either is the account or administers
/// the org. The install is kept once per owner, never copied onto each org.

/// A refusal worded for the reader, with the HTTP status and a code the app
/// and the counts read.
export class OwnerRefused extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/// How long a connect may sit on GitHub's install page.
const STATE_LIFE_SECS = 60 * 60;
const STATE_PREFIX = "github-install:";

type Org = { id: string; name: string; slug: string; manage: boolean };

// Better Auth keeps several roles comma-separated.
const manages = (role: string) => role.split(",").some((r) => r.trim() === "owner" || r.trim() === "admin");

/// The org as `userId` sees it, or a 404 for anyone not in it, so nobody
/// learns it exists.
async function memberOf(userId: string, orgId: string): Promise<Org> {
  const { rows } = await pool.query<{ name: string; slug: string; role: string }>(
    `select o.name, o.slug, m.role from member m join organization o on o.id = m."organizationId"
      where m."userId" = $1 and m."organizationId" = $2`,
    [userId, orgId],
  );
  if (!rows[0]) throw new OwnerRefused(404, "not_found", "No such organization.");
  return { id: orgId, name: rows[0].name, slug: rows[0].slug, manage: manages(rows[0].role) };
}

/// Every org `userId` is in, oldest membership first, as the organization
/// picker lists them.
export async function userOrgs(userId: string): Promise<Org[]> {
  const { rows } = await pool.query<{ id: string; name: string; slug: string; role: string }>(
    `select o.id, o.name, o.slug, m.role from member m join organization o on o.id = m."organizationId"
      where m."userId" = $1 order by m."createdAt", o.name`,
    [userId],
  );
  return rows.map((r) => ({ id: r.id, name: r.name, slug: r.slug, manage: manages(r.role) }));
}

function mustManage(org: Org): Org {
  if (!org.manage) {
    throw new OwnerRefused(403, "not_manager", `Only an owner or admin of ${org.name} can change its GitHub accounts.`);
  }
  return org;
}

const managerOf = async (userId: string, orgId: string) => mustManage(await memberOf(userId, orgId));

const notLinked = () => new OwnerRefused(409, "github_not_linked", "Link GitHub to your Wain account first.");

/// The GitHub account `userId` linked to Wain, as "Your GitHub account" shows
/// it. `login` is the one GitHub sign-in recorded, and null where it never did.
export async function githubAccount(userId: string): Promise<{ id: number; login: string | null } | null> {
  const { rows } = await pool.query<{ accountId: string; login: string | null }>(
    `select a."accountId", u."githubLogin" as login from "account" a join "user" u on u.id = a."userId"
      where a."userId" = $1 and a."providerId" = 'github' order by a."createdAt" limit 1`,
    [userId],
  );
  return rows[0] ? { id: Number(rows[0].accountId), login: rows[0].login } : null;
}

/// Starts a connect: GitHub's install page for the Wain GitHub App, carrying
/// a one-time state that names the user and the org, so GitHub's return can
/// be tied back to them. Kept in Better Auth's `verification` table by hash.
export async function connectUrl(userId: string, orgId: string): Promise<{ url: string }> {
  await managerOf(userId, orgId);
  if (!(await linkedGitHub(userId)).length) throw notLinked();
  const state = newSecret("wgs_");
  await pool.query(
    `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     values ($1, $2, $3, now() + make_interval(secs => $4), now(), now())`,
    [crypto.randomUUID(), STATE_PREFIX + hashSecret(state), JSON.stringify({ userId, orgId }), STATE_LIFE_SECS],
  );
  return { url: `${await appPage()}/installations/new?state=${encodeURIComponent(state)}` };
}

/// What GitHub's return to the setup URL came to: the org it was for, where
/// the state named one, the owner GitHub named once it was read back, and
/// the refusal, if any.
export type Finished = { org: Pick<Org, "slug" | "name"> | null; owner: SetupOwner | null; refused: OwnerRefused | null };

/// GitHub's return after an install: claims `state` once, then proves the
/// user may hold the installation's owner and links it. GitHub hands
/// `installation_id` to the browser, so it is never trusted on its own: the
/// owner is read back from GitHub and proved against the state's user.
export async function finishInstall(state: string, installationId: number): Promise<Finished> {
  const { rows } = await pool.query<{ value: string; live: boolean }>(
    `delete from verification where identifier = $1 returning value, "expiresAt" > now() as live`,
    [STATE_PREFIX + hashSecret(state)],
  );
  if (!rows[0]?.live) {
    return { org: null, owner: null, refused: new OwnerRefused(400, "expired", "This connect has expired. Start it again from Wain.") };
  }
  const { userId, orgId } = JSON.parse(rows[0].value) as { userId: string; orgId: string };
  let org: Org | null = null;
  let owner: SetupOwner | null = null;
  const done = (refused: OwnerRefused | null): Finished => ({ org, owner, refused });
  try {
    org = await memberOf(userId, orgId);
    mustManage(org);
    const found = Number.isSafeInteger(installationId) && installationId > 0 ? await installation(installationId) : null;
    if (!found) throw new OwnerRefused(404, "not_installed", "The Wain GitHub App isn't installed there.");
    owner = { login: found.account.login, type: found.account.type, repos: null };
    await link(userId, org, found);
    // Only for the page's line: a GitHub hiccup here mustn't undo the link.
    owner.repos =
      found.selection === "all" ? "all" : ((await installationRepos(found.id, false).catch(() => null))?.total ?? null);
    return done(null);
  } catch (e) {
    if (e instanceof OwnerRefused) return done(e);
    // The state is spent by now, so GitHub failing must still land the
    // browser somewhere that says to start again, not on a bare 500.
    if (e instanceof GitHubError) {
      console.error(`github ${e.status}: ${e.message}`);
      return done(new OwnerRefused(502, "github_unavailable", "GitHub didn't answer. Start the connect again from Wain."));
    }
    throw e;
  }
}

/// Links an owner the app is already installed on, by login: a second Wain
/// org holding it, or an install made on GitHub directly. Proved the same way.
export async function linkOwner(userId: string, orgId: string, rawLogin: unknown) {
  const login = typeof rawLogin === "string" ? rawLogin.trim() : "";
  if (!LOGIN.test(login)) throw new OwnerRefused(400, "invalid_login", "That isn't a GitHub user or organization.");
  const org = await managerOf(userId, orgId);
  const found = await ownerInstallation(login);
  if (!found) throw new OwnerRefused(404, "not_installed", `The Wain GitHub App isn't installed on ${login}. Connect GitHub to install it.`);
  await link(userId, org, found);
  return { id: found.account.id, login: found.account.login };
}

async function link(userId: string, org: Org, found: Installation) {
  const { account } = found;
  if (found.suspended) {
    throw new OwnerRefused(409, "suspended", `The Wain GitHub App is suspended on ${account.login}. Unsuspend it on GitHub first.`);
  }
  const mine = await linkedGitHub(userId);
  if (!mine.length) throw notLinked();
  if (account.type === "User" ? !mine.includes(account.id) : !(await anyAdmin(found.id, account.login, mine))) {
    throw account.type === "User"
      ? new OwnerRefused(403, "not_account", `Only ${account.login} can connect it. Ask them to connect it from Wain.`)
      : new OwnerRefused(
          403,
          "not_admin",
          `Only an admin of ${account.login} on GitHub can connect it. Ask one of them to connect it from Wain.`,
        );
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    // GitHub frees an id when the app is uninstalled; a row still naming the
    // new one under another owner is stale.
    await client.query(`delete from github_installation where "installationId" = $1 and "githubAccountId" <> $2`, [
      found.id,
      account.id,
    ]);
    await client.query(
      `insert into github_installation (id, "githubAccountId", login, "installationId", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, now(), now())
       on conflict ("githubAccountId") do update
         set login = excluded.login, "installationId" = excluded."installationId", "updatedAt" = now()`,
      [crypto.randomUUID(), account.id, account.login, found.id],
    );
    await client.query(
      `insert into org_github_account (id, "organizationId", "githubAccountId", login, "verifiedBy", "verifiedAt", "createdAt")
       values ($1, $2, $3, $4, $5, now(), now())
       on conflict ("organizationId", "githubAccountId") do update
         set login = excluded.login, "verifiedBy" = excluded."verifiedBy", "verifiedAt" = now()`,
      [crypto.randomUUID(), org.id, account.id, account.login, userId],
    );
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/// Whether any of the user's linked GitHub accounts administers `org`.
async function anyAdmin(installationId: number, org: string, githubIds: number[]): Promise<boolean> {
  for (const id of githubIds) {
    try {
      if (await isOrgAdmin(installationId, org, id)) return true;
    } catch (e) {
      // The app without Members (read) can't answer: say so rather than "no".
      if (e instanceof GitHubError && (e.status === 403 || e.status === 422)) {
        throw new OwnerRefused(
          409,
          "members_permission",
          `The Wain GitHub App on ${org} needs Members (read) to check who administers it. Accept its new permissions on GitHub.`,
        );
      }
      throw e;
    }
  }
  return false;
}

/// Drops an owner from the Wain org alone. The install stays on GitHub, and
/// in `github_installation`, since other orgs may hold the same owner.
export async function unlinkOwner(userId: string, orgId: string, githubAccountId: number): Promise<{ removed: boolean }> {
  await managerOf(userId, orgId);
  const { rowCount } = await pool.query(
    `delete from org_github_account where "organizationId" = $1 and "githubAccountId" = $2`,
    [orgId, githubAccountId],
  );
  return { removed: Boolean(rowCount) };
}

/// One owner row as Settings → Cloud shows it. `repos` is `"all"`, a count
/// of the chosen ones, or null while the app isn't reaching it. `type` is
/// null while it isn't installed, since only the install says. `manageUrl`
/// is GitHub's page for choosing repos and for uninstalling.
export type OwnerView = {
  id: number;
  login: string;
  type: "User" | "Organization" | null;
  avatar: string;
  state: "connected" | "not_installed" | "suspended";
  repos: "all" | number | null;
  manageUrl: string | null;
};

type Held = { githubAccountId: string; login: string; installationId: string | null };

async function held(orgId: string, githubAccountId?: number): Promise<Held[]> {
  const { rows } = await pool.query<Held>(
    `select o."githubAccountId", o.login, i."installationId"
       from org_github_account o left join github_installation i on i."githubAccountId" = o."githubAccountId"
      where o."organizationId" = $1 and ($2::bigint is null or o."githubAccountId" = $2)
      order by o."createdAt"`,
    [orgId, githubAccountId ?? null],
  );
  return rows;
}

/// The live install behind a held owner, read from GitHub each time so a
/// change made there shows on the next read. A login renamed on GitHub is
/// written back, so a repo's `owner/` still finds its org.
async function live(row: Held): Promise<Installation | null> {
  const found = row.installationId ? await installation(Number(row.installationId)) : null;
  if (found && found.account.id !== Number(row.githubAccountId)) return null;
  if (found && found.account.login !== row.login) {
    await pool.query(`update github_installation set login = $2, "updatedAt" = now() where "githubAccountId" = $1`, [
      found.account.id,
      found.account.login,
    ]);
    await pool.query(`update org_github_account set login = $2 where "githubAccountId" = $1`, [
      found.account.id,
      found.account.login,
    ]);
  }
  return found;
}

/// The GitHub card of Settings → Cloud for one org: the user's own GitHub
/// account, whether they may change the list, and every owner the org holds.
export async function listOwners(userId: string, orgId: string) {
  const org = await memberOf(userId, orgId);
  const rows = await held(orgId);
  const owners = await Promise.all(
    rows.map(async (row): Promise<OwnerView> => {
      const id = Number(row.githubAccountId);
      const found = await live(row);
      const state = !found ? "not_installed" : found.suspended ? "suspended" : "connected";
      const repos =
        state !== "connected" ? null : found!.selection === "all" ? "all" : (await installationRepos(found!.id, false)).total;
      return {
        id,
        login: found?.account.login ?? row.login,
        type: found?.account.type ?? null,
        avatar: `https://avatars.githubusercontent.com/u/${id}`,
        state,
        repos,
        manageUrl: found?.url ?? null,
      };
    }),
  );
  return { account: await githubAccount(userId), canManage: org.manage, owners };
}

/// Show repositories: the repos the app reaches on one held owner.
export async function ownerRepos(userId: string, orgId: string, githubAccountId: number) {
  await memberOf(userId, orgId);
  const [row] = await held(orgId, githubAccountId);
  if (!row) throw new OwnerRefused(404, "not_found", "This organization doesn't hold that GitHub account.");
  const found = await live(row);
  if (!found || found.suspended) {
    throw new OwnerRefused(409, "not_installed", `The Wain GitHub App isn't reaching ${row.login}. Connect it again.`);
  }
  const { repos } = await installationRepos(found.id, true);
  return { selection: found.selection, repos };
}
