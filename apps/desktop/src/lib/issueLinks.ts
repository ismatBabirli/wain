/// Issues, pull requests and tickets named in an agent's message (#191): which
/// words become links, and where a click on one goes.
///
/// The cases live in [issueLinks.fixture.json] so the iPhone and Android ports
/// can be held to the same answers.
///
/// [issueLinks.fixture.json]: ./issueLinks.fixture.json
import { openUrl } from "@tauri-apps/plugin-opener";
import { useSyncExternalStore } from "react";

import { readIssueDetail } from "@/hooks/useIssues";
import { channel } from "@/lib/channel";
import { openIssue } from "@/lib/issue";
import { invoke } from "@/lib/transport";
import type { IssueDetail, IssueFilters, IssueRef, LinearWorkspace } from "@/types/events";

export type IssueLinkKind = "linear_ticket" | "github_issue" | "github_pr";

/// What an issue, pull request or ticket URL names. `identifier` is what the
/// Issues page reads it by: `PLO-637`, or `owner/repo#84`.
export type IssueTarget =
  | { kind: "linear_ticket"; workspace: string; identifier: string }
  | { kind: "github_issue" | "github_pr"; repo: string; identifier: string };

/// A Linear identifier: team key, then number.
const LINEAR_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/// The issue, pull request or ticket `href` points at, or `null` for any other
/// link. github.com and linear.app alone: other hosts are out of scope.
export function classifyIssueUrl(href: string): IssueTarget | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const parts = url.pathname.split("/").filter(Boolean);

  if (host === "linear.app") {
    const [workspace, issue, identifier] = parts;
    if (!workspace || issue !== "issue" || !identifier || !LINEAR_ID.test(identifier)) return null;
    return { kind: "linear_ticket", workspace, identifier: identifier.toUpperCase() };
  }
  if (host === "github.com") {
    const [owner, name, section, number] = parts;
    if (!owner || !name || !number || !/^\d+$/.test(number)) return null;
    if (section !== "issues" && section !== "pull") return null;
    const repo = `${owner}/${name}`;
    return { kind: section === "pull" ? "github_pr" : "github_issue", repo, identifier: `${repo}#${number}` };
  }
  return null;
}

/// A bare reference found in a run of prose.
export type IssueMatch = { start: number; end: number; href: string };

/// A character a reference may not sit against: it would be part of a word, a
/// path, a branch name, a URL or a query string rather than standing alone.
const JOINED = /[A-Za-z0-9_/\\.\-#@:=+&?%$~]/;

/// A `.` or `:` ends a sentence after a reference, but before a letter or digit
/// it is a file name (`PLO-637.md`) or a locator.
function standsAlone(text: string, start: number, end: number): boolean {
  if (start > 0 && JOINED.test(text[start - 1])) return false;
  const next = text[end];
  if (next === undefined) return true;
  if (next === "." || next === ":") return !/[A-Za-z0-9]/.test(text[end + 1] ?? "");
  return !JOINED.test(next);
}

const BARE_LINEAR = /#?([A-Z][A-Z0-9]*)-(\d+)/g;
// GitHub's own rules: an owner is letters, digits and inner hyphens; a repo
// adds `.` and `_`.
const REPO_REF = /([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)#(\d+)/g;

/// Every bare reference in `text`, a run of prose with no markdown left in it:
/// `PLO-637` or `#PLO-637` where PLO is one of the workspace's team keys,
/// written in capitals, and `owner/repo#84`. **Never a bare `#84`**: a number
/// alone names no repository, and the message this was built for named two.
/// Code, links and file paths are the caller's to skip, since only it can see
/// the markdown around the text.
export function findIssueRefs(text: string, workspace: LinearWorkspace | null): IssueMatch[] {
  const found: IssueMatch[] = [];

  for (const m of text.matchAll(REPO_REF)) {
    const start = m.index;
    const end = start + m[0].length;
    if (m[2] === "." || m[2] === ".." || !standsAlone(text, start, end)) continue;
    found.push({ start, end, href: `https://github.com/${m[1]}/${m[2]}/issues/${m[3]}` });
  }

  if (workspace && workspace.teamKeys.length > 0) {
    const keys = new Set(workspace.teamKeys);
    for (const m of text.matchAll(BARE_LINEAR)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!keys.has(m[1]) || !standsAlone(text, start, end)) continue;
      if (found.some((f) => f.start < end && start < f.end)) continue;
      const href = `https://linear.app/${workspace.urlKey}/issue/${m[1]}-${m[2]}`;
      found.push({ start, end, href });
    }
  }

  return found.sort((a, b) => a.start - b.start);
}

/// The connected Linear workspace, as `App` last read it from the integrations.
/// A module store, since every message on screen reads it and none of them is
/// anywhere near `App`.
let workspace: LinearWorkspace | null = null;
let githubConnected = false;
const changed = channel<void>();

export function setIssueLinkContext(next: { workspace: LinearWorkspace | null; github: boolean }): void {
  const same =
    githubConnected === next.github &&
    workspace?.urlKey === next.workspace?.urlKey &&
    workspace?.teamKeys.join() === next.workspace?.teamKeys.join();
  githubConnected = next.github;
  if (same) return;
  workspace = next.workspace;
  changed.emit();
}

export function useLinearWorkspace(): LinearWorkspace | null {
  return useSyncExternalStore(changed.subscribe, () => workspace, () => workspace);
}

/// What [`routeIssueLink`] needs from the app, passed in so a test can stand
/// each one in.
export type RouteContext = {
  workspace: LinearWorkspace | null;
  githubConnected: boolean;
  /// The GitHub repos of the attached projects, `owner/repo`.
  attachedRepos: () => Promise<string[]>;
  read: (identifier: string) => Promise<IssueDetail>;
  /// How long a read may take before the browser is the answer.
  timeoutMs: number;
};

/// Where a click goes: `issue` to open on the Issues page, or `null` for the
/// browser — every PR, another workspace, a repo not attached, and anything
/// Wain cannot read in about a second. `kind` is what the read found, so an
/// issue URL that is really a PR reports as one, and `url` is that PR's own.
export type IssueRoute = { issue: IssueRef | null; kind: IssueLinkKind; url: string | null };

export async function routeIssueLink(target: IssueTarget, ctx: RouteContext): Promise<IssueRoute> {
  const browser: IssueRoute = { issue: null, kind: target.kind, url: null };
  if (target.kind === "github_pr") return browser;
  let asked = target.identifier;
  if (target.kind === "linear_ticket") {
    if (ctx.workspace?.urlKey.toLowerCase() !== target.workspace.toLowerCase()) return browser;
  } else {
    if (!ctx.githubConnected) return browser;
    const repo = target.repo.toLowerCase();
    const repos = await ctx.attachedRepos().catch(() => []);
    const attached = repos.find((r) => r.toLowerCase() === repo);
    if (!attached) return browser;
    // Read under the attached repo's own spelling: the identifier the read
    // answers with becomes the page's repo and the key its task links use.
    asked = `${attached}${asked.slice(asked.lastIndexOf("#"))}`;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ctx.timeoutMs);
  });
  const detail = await Promise.race([ctx.read(asked).catch(() => null), late]);
  clearTimeout(timer);
  if (!detail) return browser;
  // `gh issue view` answers a PR's number too, with its `/pull/` URL.
  if (/\/pull\/\d+/.test(detail.url)) return { issue: null, kind: "github_pr", url: detail.url };
  const { tracker, id, identifier, title, url } = detail;
  return { issue: { tracker, id, identifier, title, url }, kind: target.kind, url: null };
}

/// "About a second" (#191): a Linear read takes a few hundred milliseconds, a
/// `gh issue view` most of one.
const READ_TIMEOUT_MS = 1500;

let repos: { at: number; list: Promise<string[]> } | null = null;

/// The attached projects' GitHub repos, as the Issues page's repo menu lists
/// them, held a minute so a click waits on them at most once.
function attachedRepos(): Promise<string[]> {
  if (!repos || Date.now() - repos.at > 60_000) {
    const list = invoke<IssueFilters>("list_issue_filters", { tracker: "github", repo: null }).then((f) =>
      f.teams.map((team) => team.id),
    );
    repos = { at: Date.now(), list };
    list.catch(() => (repos = null));
  }
  return repos.list;
}

/// A click on an issue, PR or ticket link in a message: the Issues page where
/// [`routeIssueLink`] finds the issue, the system browser for everything else
/// and for ⌘-click (Ctrl elsewhere) — never Wain's Browser pane, which is per
/// chat and rarely signed in to GitHub or Linear. Reported by kind and
/// destination alone, never the URL or ID.
export async function openIssueLink(
  href: string,
  target: IssueTarget,
  { bare, external }: { bare: boolean; external: boolean },
): Promise<void> {
  const { issue, kind, url } = external
    ? { issue: null, kind: target.kind, url: null }
    : await routeIssueLink(target, {
        workspace,
        githubConnected,
        attachedRepos,
        read: (identifier) => readIssueDetail({ identifier, id: identifier }),
        timeoutMs: READ_TIMEOUT_MS,
      });
  void invoke("track_issue_link", { kind, bare, destination: issue ? "issues_panel" : "browser" }).catch(() => {});
  if (issue) openIssue(issue);
  else void openUrl(url ?? href).catch(console.error);
}
