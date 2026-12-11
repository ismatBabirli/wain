import { pickable, serverConnected } from "@/lib/servers";
import { displayPath, qualify, serverOfPath, type ServerId } from "@/lib/transport";
import type { Project } from "@/types/events";

/// One project as the reader thinks of it: every checkout of one repository,
/// whichever machines hold them. A repo with no shared remote, or on a server
/// too old to report one, is a project of one checkout, keyed on its path.
export type ProjectGroup = { key: string; name: string; checkouts: Project[] };

export const projectKey = (project: Project): string => project.remote ?? project.path;

/// Each group sits where its first checkout does, so the reader's order holds.
export function groupProjects(projects: Project[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const project of projects) {
    const key = projectKey(project);
    const group = groups.get(key);
    if (group) group.checkouts.push(project);
    else groups.set(key, { key, name: project.name, checkouts: [project] });
  }
  return [...groups.values()];
}

/// The key of whichever project `path` is a checkout of. A path nobody attached
/// is its own project, as it was before projects grouped.
export function keyOfPath(projects: Project[], path: string): string {
  const project = projects.find((p) => p.path === path);
  return project ? projectKey(project) : path;
}

/// Every checkout of the project `path` belongs to, which for a path nobody
/// attached is none.
export function checkoutsOf(projects: Project[], path: string): Project[] {
  const key = keyOfPath(projects, path);
  return projects.filter((p) => projectKey(p) === key);
}

/// Where a clone lands on any machine, `~/wain/<name>`, as the attach dialog and
/// a PR's start make it. A checkout's own path is canonical, so never this.
const STAND_IN = "/~/wain/";

/// A stand-in at `~/wain/<name>` on each of `servers` holding none of
/// `checkouts`, so a picker offers every machine before the repo is on it.
/// Picking one clones or attaches there first; nothing is ever sent to it.
export function cloneStandIns(remote: string, checkouts: Project[], servers: ServerId[]): Project[] {
  const name = remote.split("/").pop() ?? remote;
  return servers
    .filter((server) => !checkouts.some((p) => serverOfPath(p.path) === server))
    .map((server) => ({ path: qualify(`${STAND_IN}${name}`, server), name, space: null, remote, lastSelected: "" }));
}

/// Whether `path` is one of [`cloneStandIns`] rather than a checkout on disk.
export const isStandIn = (path: string): boolean => displayPath(path).startsWith(STAND_IN);

/// The machines a new task in `path`'s project can run on: its checkouts, then a
/// stand-in on every other machine in `servers`, offline ones included so they
/// read as offline rather than missing (#340). A project with no shared remote
/// is its one checkout, since no other machine can hold it.
export function taskMachines(projects: Project[], path: string, servers: ServerId[]): Project[] {
  const checkouts = checkoutsOf(projects, path);
  const remote = checkouts[0]?.remote;
  return remote ? [...checkouts, ...cloneStandIns(remote, checkouts, servers)] : checkouts;
}

/// The one path a project's runs and filter entry go under, so sessions from
/// several checkouts land together. It stays a real path, which is what a
/// heading's click and the stored filter both need.
export function leadPath(projects: Project[], path: string): string {
  return checkoutsOf(projects, path)[0]?.path ?? path;
}

/// Where a new task may be sent by hand: up, and [`pickable`].
const offered = (server: ServerId): boolean => serverConnected(server) && pickable(server);

/// The checkout a new task lands on: the newest pick still reachable, since one
/// on a dropped server could not send. With none reachable, the newest anyway,
/// off Cloud wherever the project has a checkout elsewhere.
export function lastUsedCheckout(
  checkouts: Project[],
  connected: (server: ServerId) => boolean = offered,
): Project {
  const newest = (list: Project[]) =>
    list.reduce((best, p) => (p.lastSelected > best.lastSelected ? p : best));
  const reachable = checkouts.filter((p) => connected(serverOfPath(p.path)));
  const ordinary = checkouts.filter((p) => pickable(serverOfPath(p.path)));
  return newest(reachable.length ? reachable : ordinary.length ? ordinary : checkouts);
}

/// The checkout after `path` that could send, wrapping, so one key steps every
/// machine and comes back round. `null` where no other one is up to step to,
/// since a disconnected checkout is one the picker refuses too.
export function nextCheckout(
  checkouts: Project[],
  path: string,
  connected: (server: ServerId) => boolean = offered,
): Project | null {
  const at = checkouts.findIndex((p) => p.path === path);
  for (let step = 1; step <= checkouts.length; step++) {
    const next = checkouts[(at + step) % checkouts.length];
    if (next.path !== path && connected(serverOfPath(next.path))) return next;
  }
  return null;
}

/// The one machine every checkout sits on, or `null` where they span several.
export function soleServer(checkouts: Project[]): ServerId | null {
  const servers = new Set(checkouts.map((p) => serverOfPath(p.path)));
  return servers.size === 1 ? serverOfPath(checkouts[0].path) : null;
}

/// The label a project's group reads under (#453): the reader's rename where
/// one was made, else the folder name it attached under.
export const displayNameOf = (project: Project): string => project.displayName ?? project.name;

/// UTF-8 byte order, the server's tie-break (#453 review): JS string order
/// is UTF-16 code units, which disagrees on astral characters.
export function byteCompare(a: string, b: string): number {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  const n = Math.min(ea.length, eb.length);
  for (let i = 0; i < n; i++) {
    if (ea[i] !== eb[i]) return ea[i] - eb[i];
  }
  return ea.length - eb.length;
}

/// Instant milliseconds for a stamp, or NaN unless it is RFC3339 — the
/// only format the server accepts. Date.parse alone also takes bare years
/// and other shapes a malformed cache entry could carry.
export function parseStamp(at: string | undefined): number {
  if (!at) return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|([+-]\d{2}):(\d{2}))$/.exec(at);
  if (!m) return NaN;
  const [yr, mo, dy, hh, mi, ss] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  const leap = (yr % 4 === 0 && yr % 100 !== 0) || yr % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (mo < 1 || mo > 12 || dy < 1 || dy > days || hh > 23 || mi > 59 || ss > 59) return NaN;
  if (m[8] !== "Z" && (Number(m[9]) > 23 || Number(m[10]) > 59)) return NaN;
  return Date.parse(at);
}

/// Revisions already handed out this session, per group (#453 review): two
/// edits submitted before the first reply must not share a revision, or
/// the server tie-break would let the earlier intent win over the later.
const issuedRevisions = new Map<string, number>();

/// One revision for a whole group action (#453 review): now, advanced past
/// every stamp this group already carries and every revision already
/// issued for it, so all checkouts the write fans out to stamp the same
/// revision and no host's clock can let an older action win.
export function nextGroupRevision(projects: Project[], key: string): string {
  let newestMs = -Infinity;
  for (const p of projects) {
    if (projectKey(p) !== key) continue;
    for (const at of [p.labelAt, p.collapsedAt]) {
      const ms = parseStamp(at);
      if (!Number.isNaN(ms) && ms > newestMs) newestMs = ms;
    }
  }
  const issued = issuedRevisions.get(key) ?? -Infinity;
  const ms = Math.max(Date.now(), newestMs === -Infinity ? -Infinity : newestMs + 1, issued + 1);
  issuedRevisions.set(key, ms);
  return new Date(ms).toISOString();
}

/// A group's label and collapsed state are filed per checkout (#453), so a copy
/// attached after the rename has neither of its own. Each field's newest write
/// wins — an explicit clear is a write too, stamped like any other, so a stale
/// sibling reconnecting later cannot resurrect either. Writes predating the
/// stamps fall back to the first reachable sibling, then the first sibling.
export function inheritGroupPrefs(projects: Project[]): Project[] {
  const byKey = new Map<string, Project[]>();
  for (const p of projects) {
    const key = projectKey(p);
    byKey.set(key, [...(byKey.get(key) ?? []), p]);
  }
  // Newest stamp wins; equal stamps break on the payload, as the server's
  // tie-break does, so checkout order cannot flip the displayed value.
  // Stamps rank by instant, not string: an offset-formatted or malformed
  // stamp from an older build must not outrank a valid UTC one.
  const newest = <T,>(sibs: Project[], atOf: (p: Project) => string | undefined, payloadOf: (p: Project) => T, payloadGt: (a: T, b: T) => boolean) => {
    let best: Project | undefined;
    let bestMs = NaN;
    for (const s of sibs) {
      const ms = parseStamp(atOf(s));
      if (Number.isNaN(ms)) continue;
      if (!best || ms > bestMs || (ms === bestMs && payloadGt(payloadOf(s), payloadOf(best)))) {
        best = s;
        bestMs = ms;
      }
    }
    return best;
  };
  const settled = new Map<string, { displayName?: string; collapsed?: boolean }>();
  for (const [key, sibs] of byKey) {
    const reachable = sibs.filter((s) => serverConnected(serverOfPath(s.path)));
    const pool = reachable.length ? reachable : sibs;
    const labelWinner = newest(sibs, (s) => s.labelAt, (s) => s.displayName ?? "", (a, b) => byteCompare(a, b) > 0);
    const collapsedWinner = newest(sibs, (s) => s.collapsedAt, (s) => (s.collapsed === undefined ? 0 : s.collapsed ? 2 : 1), (a, b) => a > b);
    settled.set(key, {
      displayName: labelWinner
        ? labelWinner.displayName
        : (pool.find((s) => s.displayName)?.displayName ?? sibs.find((s) => s.displayName)?.displayName),
      collapsed: collapsedWinner ? collapsedWinner.collapsed : pool[0].collapsed,
    });
  }
  return projects.map((p) => {
    const pref = settled.get(projectKey(p))!;
    const displayName =
      serverConnected(serverOfPath(p.path)) &&
      p.displayName &&
      !byKey.get(projectKey(p))!.some((s) => s.labelAt)
        ? p.displayName
        : pref.displayName;
    const collapsed = pref.collapsed;
    return displayName === p.displayName && collapsed === p.collapsed
      ? p
      : { ...p, displayName, collapsed };
  });
}

/// Every group expanded, for a list narrowed to matching rows (#453): a
/// collapsed group whose rows a search just matched would hide the very rows
/// the reader asked for. Identity when nothing is collapsed.
export function expandedProjects(projects: Project[], relax: boolean): Project[] {
  if (!relax) return projects;
  return projects.map((p) => (p.collapsed ? { ...p, collapsed: undefined } : p));
}

/// A space is filed per checkout, so a copy attached after the filing has no
/// tag of its own. It takes the first tag among its siblings; its own wins.
export function inheritSpaces(projects: Project[]): Project[] {
  const spaces = new Map<string, string>();
  for (const project of projects) {
    if (project.space && !spaces.has(projectKey(project))) spaces.set(projectKey(project), project.space);
  }
  return projects.map((p) => (p.space ? p : { ...p, space: spaces.get(projectKey(p)) ?? null }));
}
