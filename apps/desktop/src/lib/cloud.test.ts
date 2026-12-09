import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => null, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

const cloud = await import("./cloud");
import type { CloudMachine, WorkStatus } from "@/types/events";
import type { CloudOrgState, CloudState } from "./cloud";

const org = (over: Partial<CloudOrgState> = {}): CloudOrgState => ({
  id: "o1",
  slug: "plorigo",
  name: "Plorigo",
  plan: { id: "plus", name: "Plus" },
  trial: { open: false, on: false },
  leftCents: 3120,
  awake: 1,
  awakeCap: 10,
  largest: "8cpu-16gb",
  manage: true,
  blocked: {},
  refused: null,
  ...over,
});

const SIZES = [
  { id: "2cpu-4gb", name: "Small", vcpu: 2, memoryGb: 4, perHourCents: 5 },
  { id: "4cpu-8gb", name: "Medium", vcpu: 4, memoryGb: 8, perHourCents: 10 },
  { id: "8cpu-16gb", name: "Large", vcpu: 8, memoryGb: 16, perHourCents: 20 },
];

const state = (orgs: CloudOrgState[], repo: Partial<NonNullable<CloudState["repo"]>> | null = {}): CloudState => ({
  signedIn: true,
  site: "https://wainhq.com",
  sizes: SIZES,
  defaultSize: "4cpu-8gb",
  lastSize: null,
  orgs,
  repo: repo && { slug: "plorigo/wain", owner: "plorigo", orgIds: orgs.map((o) => o.id), refused: null, ...repo },
});

describe("cloudRow", () => {
  it("draws nothing signed out, off GitHub, or where the site has no Cloud", () => {
    expect(cloud.cloudRow(null).kind).toBe("hidden");
    expect(cloud.cloudRow({ ...state([org()]), signedIn: false }).kind).toBe("hidden");
    expect(cloud.cloudRow(state([org()], null)).kind).toBe("hidden");
  });

  it("names the one org that pays, or asks which of several", () => {
    expect(cloud.cloudRow(state([org()]))).toMatchObject({ kind: "one", org: { name: "Plorigo" } });
    const two = cloud.cloudRow(state([org(), org({ id: "o2", name: "Chatale AI" })]));
    expect(two).toMatchObject({ kind: "many", orgs: [{ name: "Plorigo" }, { name: "Chatale AI" }] });
    // An org of the user's that doesn't hold the repo is no payer.
    expect(cloud.cloudRow(state([org(), org({ id: "o2" })], { orgIds: ["o1"] })).kind).toBe("one");
  });

  it("greys Cloud with the site's reason, and See plans or the trial only for a manager", () => {
    const noPlan = { code: "no_plan", message: "No plan on Side Projects" };
    expect(cloud.cloudRow(state([org({ refused: noPlan })]))).toMatchObject({
      kind: "greyed",
      reason: "No plan on Side Projects",
      action: { kind: "plans", label: "See plans" },
    });
    expect(cloud.cloudRow(state([org({ refused: noPlan, trial: { open: true, on: false } })]))).toMatchObject({
      action: { label: "Try Cloud: $5 free" },
    });
    expect(cloud.cloudRow(state([org({ refused: noPlan, manage: false })]))).toMatchObject({ action: null });
    const cap = { code: "machine_cap", message: "Plorigo has 10 of 10 Cloud machines awake." };
    expect(cloud.cloudRow(state([org({ refused: cap })]))).toMatchObject({ kind: "greyed", action: null });
  });

  it("offers Connect GitHub where no org holds the repo, through an org the user runs", () => {
    const refused = { code: "no_org", message: "Connect plorigo's GitHub to use Cloud." };
    const row = cloud.cloudRow(state([org({ id: "o9", manage: false }), org()], { orgIds: [], refused }));
    expect(row).toMatchObject({ kind: "greyed", reason: refused.message, action: { kind: "github", org: { id: "o1" } } });
  });
});

describe("sizes and money", () => {
  it("reads a size id and prices", () => {
    expect(cloud.sizeLabel("8cpu-16gb")).toBe("8 vCPU · 16 GB");
    expect(cloud.sizeParts("2cpu-4gb")).toEqual({ vcpu: 2, gb: 4 });
    expect(cloud.sizeLabel("huge")).toBe("huge");
    expect(cloud.money(3120)).toBe("$31.20");
    expect(cloud.money(43.3)).toBe("$0.43");
    expect(cloud.orgLine(org())).toBe("Plus · $31.20 left");
    expect(cloud.orgLine(org({ trial: { open: false, on: true }, leftCents: 90 }))).toBe("Free trial · $0.90 left");
  });

  it("starts on the last size picked unless this org's plan lacks it", () => {
    const s = { ...state([org()]), lastSize: "8cpu-16gb" };
    expect(cloud.startingSize(s, org())).toBe("8cpu-16gb");
    expect(cloud.startingSize(s, org({ blocked: { "8cpu-16gb": "Plus and up" } }))).toBe("4cpu-8gb");
    expect(cloud.startingSize(state([org()]), org())).toBe("4cpu-8gb");
  });
});

describe("leftBehind", () => {
  const work = (over: Partial<WorkStatus>): WorkStatus => ({
    dirty: 0,
    branch: "main",
    upstream: "origin/main",
    ahead: 0,
    defaultBranch: "main",
    aheadOfBase: 0,
    ...over,
  });

  it("says what the checkout holds that GitHub doesn't", () => {
    expect(cloud.leftBehind(work({ ahead: 2, dirty: 3 }), "This Mac")).toBe(
      "2 unpushed commits and 3 changed files on This Mac won't come along.",
    );
    expect(cloud.leftBehind(work({ dirty: 1 }), "This Mac")).toBe("1 changed file on This Mac won't come along.");
    expect(cloud.leftBehind(work({}), "This Mac")).toBeNull();
    expect(cloud.leftBehind(null, "This Mac")).toBeNull();
  });

  it("counts a branch never pushed against the default branch", () => {
    expect(cloud.unpushedWork(work({ upstream: null, ahead: 0, aheadOfBase: 1 }))).toBe("1 unpushed commit");
  });
});

describe("a task's machine", () => {
  const machine = (over: Partial<CloudMachine> = {}): CloudMachine => ({
    id: "m1",
    repo: "plorigo/wain",
    size: "8cpu-16gb",
    state: "running",
    phase: "awake",
    pausedFor: null,
    host: "cloud",
    unreachable: null,
    seconds: 7800,
    cents: 43,
    perHourCents: 20,
    org: { id: "o1", name: "Plorigo" },
    deletesAt: null,
    deletedAt: null,
    deletedFor: null,
    bot: null,
    ...over,
  });

  it("names each state the header draws", () => {
    expect(cloud.phaseOf(machine(), false)).toBe("awake");
    expect(cloud.phaseOf(machine({ state: "starting" }), false)).toBe("starting");
    expect(cloud.phaseOf(machine({ phase: "paused", pausedFor: "idle" }), false)).toBe("paused");
    expect(cloud.phaseOf(machine({ phase: "paused" }), true)).toBe("waking");
    expect(cloud.phaseOf(machine({ phase: "paused", pausedFor: "no_credit" }), false)).toBe("out_of_time");
    expect(cloud.phaseOf(machine({ phase: "saved" }), false)).toBe("saved");
    expect(cloud.phaseOf(machine({ phase: "saved" }), true)).toBe("restoring");
    expect(cloud.phaseOf(machine({ phase: "deleted" }), true)).toBe("deleted");
    const gone = { code: "boat_not_connected", message: "Can't reach your Boat." };
    expect(cloud.phaseOf(machine({ host: "boat", phase: "paused", unreachable: gone }), true)).toBe("unreachable");
    expect(cloud.PHASE_LABEL.unreachable).toBe("Can't reach");
  });

  it("counts time awake and cost on from the listing at the open run's rate", () => {
    const listed = 1_000_000;
    const later = listed + 30 * 60_000;
    expect(cloud.spentSince(machine(), listed, later)).toEqual({ seconds: 7800 + 1800, cents: 43 + 10 });
    // A paused machine costs nothing more.
    expect(cloud.spentSince(machine({ phase: "paused" }), listed, later)).toEqual({ seconds: 7800, cents: 43 });
    expect(cloud.awakeLine(7800, 43)).toBe("Awake 2 h 10 min · $0.43");
    // On a Boat, which bills it, no cost at all.
    expect(cloud.awakeLine(7800, null)).toBe("Awake 2 h 10 min");
    expect(cloud.duration(9)).toBe("9 s");
    expect(cloud.duration(240)).toBe("4 min");
  });

  it("warns before a saved task goes, and says why one went", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    expect(cloud.machineBanner(machine({ phase: "saved", deletesAt: "2026-12-10T00:00:00Z" }), now)).toEqual({
      tone: "warn",
      text: "Plorigo has no Cloud plan or credit. This task will be deleted on 10 Dec.",
    });
    expect(
      cloud.machineBanner(
        machine({ phase: "deleted", deletedAt: "2027-01-31T00:00:00Z", deletedFor: "lapsed" }),
        now,
      ),
    ).toEqual({ tone: "gone", text: "Deleted on 31 Jan 2027: Plorigo had no Cloud plan or credit for 30 days." });
    expect(cloud.machineBanner(machine(), now)).toBeNull();
  });

  it("calls a disk full at 99%", () => {
    expect(cloud.diskLine({ usedBytes: 199e9, totalBytes: 200e9 })).toBe("The disk is full (200 GB).");
    expect(cloud.diskLine({ usedBytes: 150e9, totalBytes: 200e9 })).toBeNull();
    expect(cloud.diskLine(null)).toBeNull();
  });
});

describe("a task's start", () => {
  it("moves its steps, times the finished ones, and crosses out the one that failed", () => {
    cloud.beginStart({
      sessionId: "s1",
      repo: "plorigo/wain",
      size: "8cpu-16gb",
      org: { id: "o1", name: "Plorigo" },
      harness: "claude_code",
      projectPath: "/p/wain",
      eventId: "e1",
      message: "Fix it",
      attachments: [],
      baseRef: null,
      placed: null,
    });
    expect(cloud.startOf("s1")?.steps.machine.state).toBe("running");
    cloud.setStep("s1", "machine", "done");
    expect(cloud.startOf("s1")?.steps.machine.took).toBeGreaterThanOrEqual(0);
    cloud.setStep("s1", "clone", "running");
    cloud.failStart("s1", "Cloud is busy. Try again in a minute.");
    const start = cloud.startOf("s1")!;
    expect(start.steps.clone.state).toBe("failed");
    expect(start.steps.agent.state).toBe("waiting");
    expect(start.error).toBe("Cloud is busy. Try again in a minute.");
    cloud.endStart("s1");
    expect(cloud.startOf("s1")).toBeNull();
  });

  it("asks before settling a machine with work on it, and a second ask answers the first no", async () => {
    const first = cloud.askSettle("2 unpushed commits");
    const second = cloud.askSettle("1 changed file");
    await expect(first).resolves.toBe(false);
    cloud.answerSettle(true);
    await expect(second).resolves.toBe(true);
  });

  it("uses the exact file count and permits a neutral confirmation with no changed files", async () => {
    expect(cloud.changedFiles(1)).toBe("1 changed file");
    expect(cloud.changedFiles(3)).toBe("3 changed files");
    const answer = cloud.askSettle(cloud.changedFiles(0));
    cloud.answerSettle(false);
    await expect(answer).resolves.toBe(false);
  });
});

describe("githubSlug", () => {
  it("takes a GitHub remote alone", () => {
    expect(cloud.githubSlug("github.com/octocat/app")).toBe("octocat/app");
    expect(cloud.githubSlug("gitlab.com/octocat/app")).toBeNull();
    expect(cloud.githubSlug(null)).toBeNull();
  });
});
