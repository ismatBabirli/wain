/// What GitHub's return to the setup URL came to, handed from the setup route
/// to the page the browser lands on (#254). It rides a short-lived cookie
/// rather than the URL, since the site's pageviews send the whole URL to
/// PostHog and an owner's login is a name. Plain Node, so tests load it.

export const SETUP_COOKIE = "wain_github_setup";
export const SETUP_PAGE = "/cloud/github";

export type SetupOwner = { login: string; type: "User" | "Organization"; repos: "all" | number | null };

/// `message` is the refusal as worded for the reader, null once connected.
export type SetupOutcome = { org: string | null; owner: SetupOwner | null; message: string | null };

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const encodeOutcome = (o: SetupOutcome) => Buffer.from(JSON.stringify(o)).toString("base64url");

/// The cookie's outcome, or null for anything else. Strict, so a cookie set by
/// hand can only ever put a valid login and our own sentence shapes on screen.
export function readOutcome(text: string | undefined): SetupOutcome | null {
  if (!text || text.length > 2000) return null;
  let o: SetupOutcome;
  try {
    o = JSON.parse(Buffer.from(text, "base64url").toString());
  } catch {
    return null;
  }
  const str = (s: unknown, max: number) => s === null || (typeof s === "string" && s.length <= max);
  const owner = o?.owner;
  const ownerOk =
    owner === null ||
    (typeof owner === "object" &&
      LOGIN.test(owner.login) &&
      (owner.type === "User" || owner.type === "Organization") &&
      (owner.repos === null || owner.repos === "all" || (Number.isSafeInteger(owner.repos) && owner.repos >= 0)));
  return o && str(o.org, 200) && str(o.message, 400) && ownerOk ? o : null;
}

/// "All repositories", "1 repository", "3 repositories".
export const reposLine = (repos: "all" | number) =>
  repos === "all" ? "All repositories" : `${repos} ${repos === 1 ? "repository" : "repositories"}`;
