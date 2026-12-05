import { beforeEach, describe, expect, it } from "vitest";

import {
  activityLine,
  ago,
  baseLine,
  baseNotice,
  baseNoticeSkipped,
  buildTime,
  changeItems,
  keptLine,
  logTone,
  requestCloudProject,
  rowLine,
  skipBaseNotice,
  stateTitle,
  stepTime,
  takeCloudProject,
  versionChoices,
  type Build,
  type BuildStep,
  type CloudProject,
} from "@/lib/cloudProjects";

const step = (name: string, state: BuildStep["state"], ms: number | null = null): BuildStep => ({
  kind: "build",
  name,
  app: null,
  state,
  ms,
  log: [],
});

const build = (over: Partial<Build>): Build => ({
  id: "b1",
  status: "building",
  saving: false,
  steps: [step("Start the machine", "done", 12_000), step("Install", "done", 100_000), step("Build web", "running"), step("Test web", "waiting"), step("Save the base", "waiting")],
  at: 2,
  reason: null,
  commit: null,
  startedAt: "2026-12-03T10:00:00Z",
  endedAt: null,
  seconds: 240,
  ...over,
});

const project = (over: Partial<CloudProject>): CloudProject => ({
  id: "p1",
  repo: "plorigo/wain",
  branch: "main",
  env: [],
  runtime: [],
  install: "",
  apps: [],
  detected: [],
  state: "not_built",
  base: null,
  build: null,
  activity: [],
  ...over,
});

const BASE = { buildId: "b0", builtAt: "2026-12-03T12:00:00Z", commit: "abc", seconds: 372 };

describe("the base card's words", () => {
  it("says each state as the boards do", () => {
    expect([stateTitle(project({ state: "ready" })), baseLine(project({ state: "ready", base: BASE }))]).toEqual(["Ready", "Built 3 Dec from main · 6 min"]);
    expect(baseLine(project({ state: "out_of_date", base: BASE }))).toBe("The setup changed since the last build. Built 3 Dec from main · 6 min");
    expect([stateTitle(project({ state: "building", build: build({}) })), baseLine(project({ state: "building", build: build({}) }))]).toEqual([
      "Building",
      "Step 3 of 5 · Build web",
    ]);
    expect(baseLine(project({ state: "not_built" }))).toBe("No base yet");
  });

  it("names the step a build failed at, or the site's reason where no step failed", () => {
    const failed = build({ status: "failed", steps: [step("Start the machine", "done"), step("Test api", "failed")], at: 1 });
    expect(stateTitle(project({ state: "failed", build: failed }))).toBe("Failed at Test api");
    expect(baseLine(project({ state: "failed", build: failed }))).toBe("3 Dec from main · after 4 min");
    const stalled = build({ status: "failed", at: null, reason: "No progress for an hour, so the build stopped." });
    expect([stateTitle(project({ state: "failed", build: stalled })), baseLine(project({ state: "failed", build: stalled }))]).toEqual([
      "Failed",
      "No progress for an hour, so the build stopped.",
    ]);
  });

  it("says a stopped build in the site's words and where it stopped", () => {
    const stopped = build({ status: "stopped", reason: "Stopped: Plorigo is out of Cloud time.", steps: [step("Start the machine", "done"), step("Install", "done"), step("Build web", "stopped"), step("Test web", "waiting"), step("Save the base", "waiting")] });
    expect([stateTitle(project({ state: "stopped", build: stopped })), baseLine(project({ state: "stopped", build: stopped }))]).toEqual([
      "Stopped: Plorigo is out of Cloud time.",
      "At step 3 of 5 · Build web",
    ]);
  });

  it("times steps to the second and builds to the minute", () => {
    expect([stepTime(12_000), stepTime(100_000), stepTime(120_000)]).toEqual(["12 s", "1 min 40 s", "2 min"]);
    expect([buildTime(40), buildTime(372), buildTime(3900)]).toEqual(["40 s", "6 min", "1 h 5 min"]);
  });
});

describe("a Projects row", () => {
  it("says when the base was built and how long it took, or the step a build is on", () => {
    expect(rowLine({ id: "p", repo: "r", state: "ready", builtAt: BASE.builtAt, seconds: 372, step: null })).toBe("Built 3 Dec · 6 min");
    expect(rowLine({ id: "p", repo: "r", state: "building", builtAt: null, step: { at: 2, of: 5, name: "Build web" } })).toBe("Step 3 of 5 · Build web");
    expect(rowLine({ id: "p", repo: "r", state: "not_built", builtAt: null, step: null })).toBe("No base yet");
  });
});

describe("Detect again's changes", () => {
  it("cuts a runtime change into each tool that moved", () => {
    const from = [{ tool: "node", version: "22" }, { tool: "pnpm", version: "10" }, { tool: "go", version: "1.24" }];
    const to = [{ tool: "node", version: "24" }, { tool: "pnpm", version: "10" }, { tool: "rust", version: "stable" }];
    expect(changeItems({ part: "runtime", from, to })).toEqual([
      { kind: "version", tool: "node", from: "22", to: "24" },
      { kind: "tool_added", tool: "rust", to: "stable" },
      { kind: "tool_removed", tool: "go" },
    ]);
  });

  it("cuts an apps change into new apps and changed commands", () => {
    const web = { name: "web", path: "apps/web", build: "pnpm build", test: "pnpm test", enabled: true };
    const cli = { name: "cli", path: ".", build: "cargo build -p wain", test: "cargo test -p wain", enabled: true };
    expect(changeItems({ part: "apps", from: [web], to: [{ ...web, test: "pnpm test --run" }, cli] })).toEqual([
      { kind: "command", app: "web", field: "test", from: "pnpm test", to: "pnpm test --run" },
      { kind: "app_added", app: cli },
    ]);
    expect(changeItems({ part: "env", from: ["A", "B"], to: ["B", "C"] })).toEqual([
      { kind: "env_added", names: ["C"] },
      { kind: "env_removed", names: ["A"] },
    ]);
  });

  it("says why an edited part stays", () => {
    expect(keptLine("install")).toBe("Install was edited, so it stays.");
    expect(keptLine("apps")).toBe("Apps were edited, so they stay.");
  });
});

describe("the rest of the page", () => {
  it("offers the current version and the image's own", () => {
    expect(versionChoices("node", "22")).toEqual(["24", "22", "20", "18", ""]);
    expect(versionChoices("node", "22.19.0")).toEqual(["22.19.0", "24", "22", "20", "18", ""]);
  });

  it("draws command echoes back and failures red", () => {
    expect(["> next build", "✗ src/paywall.test.ts", "Compiled"].map(logTone)).toEqual(["echo", "bad", "plain"]);
  });

  it("says activity by first name, and how long ago", () => {
    expect(activityLine({ who: { id: "u", name: "Ismat Babirli" }, action: "reveal", names: ["X"], at: "" })).toEqual({ who: "Ismat", verb: "revealed" });
    expect(activityLine({ who: null, action: "set", names: ["X"], at: "" })).toEqual({ who: "Someone", verb: "saved" });
    const now = Date.parse("2026-12-05T12:00:00Z");
    expect([ago("2026-12-05T11:59:30Z", now), ago("2026-12-05T10:00:00Z", now), ago("2026-12-04T11:00:00Z", now)]).toEqual(["now", "2h", "1d"]);
  });
});

describe("the composer's no-base notice", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    globalThis.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    } as Storage;
  });

  const answer = (...projects: ({ id: string; hasBase: boolean } | null)[]) => ({
    repo: "plorigo/wain",
    orgs: projects.map((project, i) => ({ id: `o${i}`, name: `Org ${i}`, project: project && { ...project, state: "not_built" as const } })),
  });

  it("shows where no org that could run the repo has a base, and Set up opens its project", () => {
    expect(baseNotice(answer(null))).toEqual({ org: "o0", project: null });
    expect(baseNotice(answer(null, { id: "p1", hasBase: false }))).toEqual({ org: "o1", project: "p1" });
    expect(baseNotice(answer({ id: "p1", hasBase: true }))).toBeNull();
    expect(baseNotice(answer()), "no org can run it at all").toBeNull();
  });

  it("asks only of the org that pays, where the composer knows it", () => {
    expect(baseNotice(answer({ id: "p1", hasBase: true }, null), "o1")).toEqual({ org: "o1", project: null });
    expect(baseNotice(answer({ id: "p1", hasBase: true }, null), "o0")).toBeNull();
  });

  it("stays away for a project once told not to ask", () => {
    expect(baseNoticeSkipped("plorigo/wain")).toBe(false);
    skipBaseNotice("Plorigo/Wain");
    skipBaseNotice("plorigo/wain");
    expect(baseNoticeSkipped("plorigo/wain")).toBe(true);
    expect(JSON.parse(store.get("wain.cloudBaseNoticeSkipped")!)).toEqual(["plorigo/wain"]);
  });

  it("hands Set up's project to Settings once", () => {
    requestCloudProject("o1", "p1");
    expect(takeCloudProject()).toEqual({ org: "o1", project: "p1" });
    expect(takeCloudProject()).toBeNull();
  });
});
