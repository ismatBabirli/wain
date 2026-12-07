import { createSign } from "node:crypto";

/// The Wain GitHub App's calls for Wain Cloud (#254). The app's private key
/// never leaves the site: a Cloud machine only ever holds an installation
/// token for its one repo, an hour long. Plain Node, so tests load it.

const api = () => (process.env.WAIN_GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");

/// What every machine token carries. The app must hold each of these, or
/// GitHub refuses the whole request. No `workflows`: with it a prompt-injected
/// agent could push a workflow that reads the repo's secrets. No `members`
/// either, which the app holds only to check who administers an org.
export const MACHINE_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  checks: "read",
  statuses: "read",
  actions: "read",
  metadata: "read",
} as const;

export class GitHubError extends Error {
  // Plain fields, not parameter properties, which Node's type stripping refuses.
  readonly status: number;
  /// GitHub answered from where the asked path moved to: a repo transferred
  /// to another owner or renamed still answers to its old `owner/name`.
  readonly moved: boolean;
  constructor(status: number, message: string, moved = false) {
    super(message);
    this.status = status;
    this.moved = moved;
  }
}

/// The two values every call needs. Read per call, so a route never keeps a
/// value from build time.
export const appConfigured = () => Boolean(process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY);

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/// The PEM rebuilt in its standard shape, 64 characters a line, wherever an
/// env store or a paste flattened its newlines to `\n`, to spaces or to nothing,
/// any of which OpenSSL refuses to decode.
export function readPem(text: string): string {
  const m = text.replace(/\\n/g, "\n").match(/(-----BEGIN [A-Z ]+-----)([\s\S]*?)(-----END [A-Z ]+-----)/);
  if (!m) return text;
  const body = m[2].replace(/\s+/g, "").match(/.{1,64}/g) ?? [];
  return [m[1], ...body, m[3], ""].join("\n");
}

/// The app's own JWT: ten minutes at most by GitHub's rule, backdated a minute
/// for clock drift as GitHub's docs advise.
function appJwt(): string {
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: process.env.GITHUB_APP_ID }));
  const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(readPem(process.env.GITHUB_APP_PRIVATE_KEY ?? ""));
  return `${head}.${body}.${b64url(sig)}`;
}

async function call<T>(method: string, path: string, auth: string, body?: unknown): Promise<T> {
  const res = await fetch(`${api()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${auth}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "wain-cloud",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  }).catch((e: Error) => {
    throw new GitHubError(502, `GitHub out of reach: ${e.message}`);
  });
  const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
  if (!res.ok) throw new GitHubError(res.status, json.message ?? res.statusText, res.redirected);
  return json as T;
}

const missing = (e: unknown) => e instanceof GitHubError && e.status === 404;

let page: Promise<string> | undefined;

/// The app's page on GitHub, `https://github.com/apps/<slug>`, asked once per
/// process so no setting can drift from the app's real name.
export function appPage(): Promise<string> {
  page ??= call<{ html_url: string }>("GET", "/app", appJwt()).then(
    (app) => app.html_url,
    (e) => {
      page = undefined;
      throw e;
    },
  );
  return page;
}


export type Minted = { token: string; expiresAt: string };

/// An installation token, always with permissions named: without them GitHub
/// hands out every permission the app holds. `repo` is a name before its id
/// is known and the id ever after, so a rename or a deleted-and-remade repo of
/// the same name never moves a machine onto another repo. Without `repo` it
/// covers every repo the installation reaches.
export async function mintToken(
  installation: number,
  repo: { id: number } | { name: string } | null,
  permissions: Record<string, string> = MACHINE_PERMISSIONS,
): Promise<Minted> {
  const scope = !repo ? {} : "id" in repo ? { repository_ids: [repo.id] } : { repositories: [repo.name] };
  const res = await call<{ token: string; expires_at: string }>(
    "POST",
    `/app/installations/${installation}/access_tokens`,
    appJwt(),
    { ...scope, permissions },
  );
  return { token: res.token, expiresAt: res.expires_at };
}

/// Ends a token before its hour is up. Best effort: it dies on its own anyway.
export const revoke = (token: string) => call("DELETE", "/installation/token", token).catch(() => {});

/// A repo by name or by id, as `token` sees it.
export const repoInfo = (token: string, repo: string | number) =>
  call<{ id: number; full_name: string; default_branch: string }>(
    "GET",
    typeof repo === "number" ? `/repositories/${repo}` : `/repos/${repo}`,
    token,
  );

/// Every file path at `ref`, with the blob each one is, in one call. GitHub
/// cuts a huge tree short (`truncated`), which still covers the manifests a
/// setup is read from near the root.
export async function repoTree(token: string, slug: string, ref: string): Promise<{ path: string; sha: string; size: number }[]> {
  const t = await call<{ tree: { path: string; type: string; sha: string; size?: number }[] }>(
    "GET",
    `/repos/${slug}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    token,
  );
  return t.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
}

/// One file's text by its blob id.
export async function repoBlob(token: string, slug: string, sha: string): Promise<string> {
  const b = await call<{ content: string; encoding: string }>("GET", `/repos/${slug}/git/blobs/${sha}`, token);
  return b.encoding === "base64" ? Buffer.from(b.content, "base64").toString("utf8") : b.content;
}

/// Whether GitHub user `githubId` can push to `slug` today, asked with an
/// installation token on that repo. By id, since a login can be renamed.
export async function canPush(token: string, slug: string, githubId: number): Promise<{ login: string; push: boolean }> {
  const { login } = await call<{ login: string }>("GET", `/user/${githubId}`, token);
  try {
    const p = await call<{ permission?: string; user?: { permissions?: { push?: boolean } } | null }>(
      "GET",
      `/repos/${slug}/collaborators/${encodeURIComponent(login)}/permission`,
      token,
    );
    const push = p.user?.permissions?.push ?? (p.permission === "admin" || p.permission === "write");
    return { login, push };
  } catch (e) {
    if (missing(e)) return { login, push: false };
    throw e;
  }
}

export type Account = { id: number; login: string; type: "User" | "Organization" };

/// An installation as Wain shows it. `url` is GitHub's page for choosing its
/// repos and uninstalling it.
export type Installation = {
  id: number;
  account: Account;
  selection: "all" | "selected";
  suspended: boolean;
  url: string;
};

type RawInstallation = {
  id: number;
  account: { id: number; login: string; type: string };
  repository_selection?: string;
  suspended_at?: string | null;
  html_url: string;
};

const view = (i: RawInstallation): Installation => ({
  id: i.id,
  account: { id: i.account.id, login: i.account.login, type: i.account.type === "Organization" ? "Organization" : "User" },
  selection: i.repository_selection === "selected" ? "selected" : "all",
  suspended: Boolean(i.suspended_at),
  url: i.html_url,
});

/// The installation covering `slug` (`owner/name`), or null where the app
/// isn't installed there. Its `account.id` names the owner as
/// `org_github_account` keys it, whatever the owner is called today.
export const installationFor = async (slug: string): Promise<Installation | null> => (await repoInstallation(slug)).installation;

/// `installationFor`, and where none covers `slug`, whether GitHub looked for
/// it at a new home: the repo moved away from the owner its name gives, so
/// that owner's install, connected or not, can't help (#339).
export async function repoInstallation(slug: string): Promise<{ installation: Installation | null; moved: boolean }> {
  try {
    return { installation: view(await call<RawInstallation>("GET", `/repos/${slug}/installation`, appJwt())), moved: false };
  } catch (e) {
    if (missing(e)) return { installation: null, moved: (e as GitHubError).moved };
    throw e;
  }
}

/// An installation by id, or null once it is uninstalled.
export async function installation(id: number): Promise<Installation | null> {
  try {
    return view(await call<RawInstallation>("GET", `/app/installations/${id}`, appJwt()));
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

/// The app's installation on a GitHub user or org by login, or null where it
/// isn't installed there.
export async function ownerInstallation(login: string): Promise<Installation | null> {
  for (const kind of ["orgs", "users"]) {
    try {
      return view(await call<RawInstallation>("GET", `/${kind}/${encodeURIComponent(login)}/installation`, appJwt()));
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }
  return null;
}

export type Repo = { id: number; fullName: string; private: boolean };

/// How many repos an installation reaches and, with `list`, which: a thousand
/// at most, which no Settings list needs more than.
export async function installationRepos(id: number, list: boolean): Promise<{ total: number; repos: Repo[] }> {
  const { token } = await mintToken(id, null, { metadata: "read" });
  try {
    const repos: Repo[] = [];
    let total = 0;
    for (let n = 1; n <= (list ? 10 : 1); n++) {
      const res = await call<{ total_count: number; repositories: { id: number; full_name: string; private: boolean }[] }>(
        "GET",
        `/installation/repositories?per_page=${list ? 100 : 1}&page=${n}`,
        token,
      );
      total = res.total_count;
      if (!list) break;
      repos.push(...res.repositories.map((r) => ({ id: r.id, fullName: r.full_name, private: r.private })));
      if (repos.length >= total || !res.repositories.length) break;
    }
    return { total, repos };
  } finally {
    await revoke(token);
  }
}

/// Whether GitHub user `githubId` is an active admin of GitHub org `org`,
/// asked through the app's install there. Needs the app's Members (read)
/// permission; GitHub refuses the token without it, which is thrown.
export async function isOrgAdmin(installation: number, org: string, githubId: number): Promise<boolean> {
  const { token } = await mintToken(installation, null, { members: "read" });
  try {
    const { login } = await call<{ login: string }>("GET", `/user/${githubId}`, token);
    const m = await call<{ state: string; role: string }>(
      "GET",
      `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`,
      token,
    );
    return m.state === "active" && m.role === "admin";
  } catch (e) {
    if (missing(e)) return false;
    throw e;
  } finally {
    await revoke(token);
  }
}
