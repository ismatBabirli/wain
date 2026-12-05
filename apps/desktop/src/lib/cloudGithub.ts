/// Settings → Cloud's GitHub card (#254), as `cloud_github` answers it: the
/// site's JSON passed through the local server whole.

export type CloudOrg = { id: string; name: string; slug: string; manage: boolean };

/// `cloud_orgs`: signed out answers `signedIn: false` and no orgs.
export type CloudOrgs = {
  signedIn: boolean;
  /// False where the site has no Cloud for this account; absent from an older server.
  open?: boolean;
  orgs: CloudOrg[];
  siteUrl: string;
  createOrgUrl: string;
  linkGithubUrl: string;
};

/// Whether Settings lists Cloud: signed in, and the site has Cloud for this
/// account. No answer yet, or a server too old to know `cloud_orgs`, lists
/// nothing; `open` absent is a server from before the gate, which listed it.
export const cloudListed = (orgs: CloudOrgs | null): boolean => !!orgs?.signedIn && orgs.open !== false;

export type GithubOwner = {
  id: number;
  login: string;
  /// Null while the app isn't installed there, so GitHub can't say.
  type: "User" | "Organization" | null;
  avatar: string;
  state: "connected" | "not_installed" | "suspended";
  repos: "all" | number | null;
  manageUrl: string | null;
};

export type GithubCard = {
  account: { id: number; login: string | null } | null;
  canManage: boolean;
  owners: GithubOwner[];
};

export type GithubRepos = { selection: "all" | "selected"; repos: { id: number; fullName: string; private: boolean }[] };

/// "All repositories", "1 repository", "3 repositories".
export const reposLine = (repos: "all" | number) =>
  repos === "all" ? "All repositories" : `${repos} ${repos === 1 ? "repository" : "repositories"}`;

/// A connected owner's line: "GitHub organization · All repositories".
export function ownerLine(owner: Pick<GithubOwner, "type" | "repos">): string {
  const kind = owner.type === "Organization" ? "GitHub organization" : owner.type === "User" ? "GitHub account" : null;
  return [kind, owner.repos === null ? null : reposLine(owner.repos)].filter(Boolean).join(" · ");
}

/// Show repositories' line under its title.
export const reachLine = (org: string, count: number) =>
  `${org}'s Cloud machines can reach ${count === 1 ? "this one" : `these ${count}`}. Each task gets one of them.`;

/// A lost-access line cut around its repo, which is set in mono: the line is
/// Wain Cloud's own sentence, so where it doesn't name the repo it is drawn whole.
export function lostParts(message: string, repo: string): [string, string, string] | null {
  const at = repo ? message.indexOf(repo) : -1;
  return at < 0 ? null : [message.slice(0, at), repo, message.slice(at + repo.length)];
}
