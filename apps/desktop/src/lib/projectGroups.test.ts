import { describe, expect, it } from "vitest";

import {
  displayNameOf,
  groupProjects,
  inheritGroupPrefs,
  inheritSpaces,
  isStandIn,
  keyOfPath,
  lastUsedCheckout,
  nextCheckout,
  nextGroupRevision,
  soleServer,
  taskMachines,
} from "@/lib/projectGroups";
import { startServers } from "@/lib/servers";
import { LOCAL, qualify, serverOfPath } from "@/lib/transport";
import type { Project, ServerInfo } from "@/types/events";

const checkout = (path: string, over: Partial<Project> = {}): Project => ({
  path,
  name: path.split("/").pop()!,
  space: null,
  lastSelected: "2026-08-01T00:00:00.000Z",
  ...over,
});
const REMOTE = "github.com/a/wain";
const here = checkout("/code/wain", { remote: REMOTE });
const there = checkout(qualify("/srv/wain", "box"), { remote: REMOTE });

describe("groupProjects", () => {
  it("merges one remote across machines, in the place of its first checkout", () => {
    const other = checkout("/code/web", { remote: "github.com/a/web" });
    const groups = groupProjects([here, other, there]);
    expect(groups.map((g) => g.key)).toEqual([REMOTE, "github.com/a/web"]);
    expect(groups[0].checkouts).toEqual([here, there]);
  });

  it("keeps a repo with no remote, or from an older server, per path", () => {
    const a = checkout("/code/a");
    const b = checkout(qualify("/code/a", "box"));
    expect(groupProjects([a, b]).map((g) => g.key)).toEqual([a.path, b.path]);
  });

  it("merges two clones on one machine", () => {
    const again = checkout("/exp/wain", { remote: REMOTE });
    expect(groupProjects([here, again])).toHaveLength(1);
  });
});

describe("keyOfPath", () => {
  it("reads a path nobody attached as its own project", () => {
    expect(keyOfPath([here, there], there.path)).toBe(REMOTE);
    expect(keyOfPath([here, there], "/gone")).toBe("/gone");
  });
});

describe("lastUsedCheckout", () => {
  const newer = { ...there, lastSelected: "2026-09-01T00:00:00.000Z" };

  it("takes the newest pick", () => {
    expect(lastUsedCheckout([here, newer], () => true)).toBe(newer);
  });

  it("passes over a machine that dropped", () => {
    expect(lastUsedCheckout([here, newer], (s) => s === "local")).toBe(here);
  });

  it("still answers with nothing reachable", () => {
    expect(lastUsedCheckout([here, newer], () => false)).toBe(newer);
  });
});

describe("nextCheckout", () => {
  const third = checkout(qualify("/srv/wain", "rack"), { remote: REMOTE });

  it("steps to the next machine and wraps", () => {
    expect(nextCheckout([here, there, third], here.path, () => true)).toBe(there);
    expect(nextCheckout([here, there, third], third.path, () => true)).toBe(here);
  });

  it("skips a machine that dropped", () => {
    expect(nextCheckout([here, there, third], here.path, (s) => s !== "box")).toBe(third);
  });

  it("answers null with nowhere else to go", () => {
    expect(nextCheckout([here], here.path, () => true)).toBeNull();
    expect(nextCheckout([here, there], here.path, (s) => s === "local")).toBeNull();
  });
});

describe("soleServer", () => {
  it("names one machine and refuses several", () => {
    expect(soleServer([there])).toBe("box");
    expect(soleServer([here, there])).toBeNull();
  });
});

describe("inheritSpaces", () => {
  it("gives a later copy its sibling's space and leaves its own alone", () => {
    const filed = { ...here, space: "Work" };
    const own = checkout("/exp/wain", { remote: REMOTE, space: "Play" });
    const [, second, third] = inheritSpaces([filed, there, own]);
    expect(second.space).toBe("Work");
    expect(third.space).toBe("Play");
  });

  it("leaves a project nobody filed unfiled", () => {
    expect(inheritSpaces([here])[0].space).toBeNull();
  });
});

describe("inheritGroupPrefs", () => {
  it("gives a later copy its sibling's label and collapsed state, leaving its own alone", () => {
    const renamed = checkout("/code/wain", { remote: REMOTE, displayName: "Wain app", collapsed: true });
    const own = checkout("/exp/wain", { remote: REMOTE, displayName: "Play" });
    const [first, second, third] = inheritGroupPrefs([renamed, there, own]);
    expect(first.displayName).toBe("Wain app");
    expect(second.displayName).toBe("Wain app");
    expect(second.collapsed).toBe(true);
    expect(third.displayName).toBe("Play");
    expect(third.collapsed).toBe(true);
  });

  it("lets the reachable checkout's expansion override a stale collapsed sibling", () => {
    const stale = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, collapsed: true });
    const live = checkout("/code/wain", { remote: REMOTE });
    const [first, second] = inheritGroupPrefs([stale, live]);
    expect(first.collapsed).toBeUndefined();
    expect(second.collapsed).toBeUndefined();
  });

  it("lets an explicit clear outrank a stale sibling label", () => {
    const stale = checkout("/code/wain", { remote: REMOTE, displayName: "Old name", labelAt: "2026-01-01T00:00:00Z" });
    const cleared = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, labelAt: "2026-02-01T00:00:00Z" });
    const [first, second] = inheritGroupPrefs([stale, cleared]);
    expect(first.displayName).toBeUndefined();
    expect(second.displayName).toBeUndefined();
  });

  it("lets a newer expansion outrank a stale sibling collapse", () => {
    const stale = checkout("/code/wain", { remote: REMOTE, collapsed: true, collapsedAt: "2026-01-01T00:00:00Z" });
    const expanded = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, collapsedAt: "2026-02-01T00:00:00Z" });
    const [first, second] = inheritGroupPrefs([stale, expanded]);
    expect(first.collapsed).toBeUndefined();
    expect(second.collapsed).toBeUndefined();
  });

  it("breaks equal stamps on the payload, whichever checkout comes first", () => {
    const at = "2026-02-01T00:00:00.000Z";
    const a = checkout("/code/wain", { remote: REMOTE, displayName: "Apple", labelAt: at, collapsedAt: at });
    const b = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, displayName: "Zebra", labelAt: at, collapsed: true, collapsedAt: at });
    for (const sibs of [[a, b], [b, a]]) {
      const [first] = inheritGroupPrefs(sibs);
      expect(first.displayName).toBe("Zebra");
      expect(first.collapsed).toBe(true);
    }
  });

  it("breaks label ties by UTF-8 bytes, not UTF-16 code units", () => {
    const at = "2026-02-01T00:00:00.000Z";
    const flask = checkout("/code/wain", { remote: REMOTE, displayName: "🧪", labelAt: at });
    const fullwidth = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, displayName: "Ｚ", labelAt: at });
    for (const sibs of [[flask, fullwidth], [fullwidth, flask]]) {
      expect(inheritGroupPrefs(sibs)[0].displayName).toBe("🧪");
    }
  });

  it("ranks stamps by instant and ignores malformed ones", () => {
    const malformed = checkout("/code/wain", { remote: REMOTE, displayName: "Stale", labelAt: "garbage", collapsed: true, collapsedAt: "garbage" });
    const valid = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, displayName: "Fresh", labelAt: "2026-01-01T00:00:00Z", collapsedAt: "2026-01-01T01:00:00Z" });
    const [first] = inheritGroupPrefs([malformed, valid]);
    expect(first.displayName).toBe("Fresh");
    expect(first.collapsed).toBeUndefined();
    // Older offset-formatted collapse loses to a newer UTC expansion.
    const offset = checkout("/code/wain", { remote: REMOTE, collapsed: true, collapsedAt: "2026-01-01T05:30:00+05:00" });
    const expanded = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, collapsedAt: "2026-01-01T01:00:00Z" });
    expect(inheritGroupPrefs([offset, expanded])[0].collapsed).toBeUndefined();
  });

  it("generates the next revision past the newest valid stamp, however formatted", () => {
    const malformed = checkout("/code/wain", { remote: REMOTE, labelAt: "garbage", collapsedAt: "2099-01-01T05:30:00+05:00" });
    const valid = checkout(qualify("/srv/wain", "box"), { remote: REMOTE, labelAt: "2099-01-01T01:00:00Z" });
    const revision = nextGroupRevision([malformed, valid], REMOTE);
    expect(Date.parse(revision)).toBe(Date.parse("2099-01-01T01:00:00Z") + 1);
  });

  it("ignores non-RFC3339 stamps and reserves each issued revision", () => {
    const other = "github.com/a/reserved";
    const bogus = checkout("/code/wain", { remote: other, displayName: "Bogus", labelAt: "2100" });
    const valid = checkout(qualify("/srv/wain", "box"), { remote: other, displayName: "Fresh", labelAt: "2099-01-01T01:00:00Z" });
    expect(inheritGroupPrefs([bogus, valid])[0].displayName).toBe("Fresh");
    const first = nextGroupRevision([bogus, valid], other);
    const second = nextGroupRevision([bogus, valid], other);
    expect(Date.parse(first)).toBe(Date.parse("2099-01-01T01:00:00Z") + 1);
    expect(Date.parse(second)).toBe(Date.parse(first) + 1);
  });

  it("rejects impossible calendar dates Date.parse would roll over", () => {
    const febKey = "github.com/a/feb30";
    const feb30 = checkout("/code/wain", { remote: febKey, displayName: "Bogus", labelAt: "2099-02-30T00:00:00Z" });
    const valid = checkout(qualify("/srv/wain", "box"), { remote: febKey, displayName: "Fresh", labelAt: "2099-01-01T01:00:00Z" });
    expect(inheritGroupPrefs([feb30, valid])[0].displayName).toBe("Fresh");
    const revision = nextGroupRevision([feb30, valid], febKey);
    expect(Date.parse(revision)).toBe(Date.parse("2099-01-01T01:00:00Z") + 1);
  });

  it("leaves an unrenamed, expanded project as it was", () => {
    expect(inheritGroupPrefs([here])[0]).toBe(here);
    expect(displayNameOf(here)).toBe("wain");
    expect(displayNameOf({ ...here, displayName: "Wain app" })).toBe("Wain app");
  });
});

describe("taskMachines", () => {
  const server = (id: string, over: Partial<ServerInfo> = {}) =>
    ({ id, name: id, on: true, status: "connected", cloud: false, cloudBot: false, via: null, ...over }) as ServerInfo;

  // #340: a paired server holding no checkout of the repo was never offered.
  it("offers every paired machine, online or not, with a stand-in where the repo is not", () => {
    const servers = startServers([
      server("worker"),
      server("asleep", { status: "disconnected" }),
      server("off", { on: false }),
      server("cloud-1", { cloud: true }),
      server("relayed", { via: "worker" }),
    ]);
    const rows = taskMachines([here], here.path, servers);
    expect(rows.map((p) => serverOfPath(p.path))).toEqual([LOCAL, "worker", "asleep"]);
    expect(rows[0]).toBe(here);
    expect(rows[1]).toMatchObject({ path: qualify("/~/wain/wain", "worker"), remote: REMOTE, name: "wain" });
    expect(rows.map((p) => isStandIn(p.path))).toEqual([false, true, true]);
  });

  it("stands in nowhere a checkout already is", () => {
    const rows = taskMachines([here, there], there.path, [LOCAL, "box", "rack"]);
    expect(rows.slice(0, 2)).toEqual([here, there]);
    expect(rows.slice(2).map((p) => serverOfPath(p.path))).toEqual(["rack"]);
  });

  it("stands in for no project without a shared remote, which no other machine can hold", () => {
    const lone = checkout("/code/scratch");
    expect(taskMachines([lone], lone.path, [LOCAL, "worker"])).toEqual([lone]);
  });
});
