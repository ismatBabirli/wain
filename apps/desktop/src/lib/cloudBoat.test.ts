import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => null, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
const answers: unknown[] = [];
vi.mock("@/lib/transport", () => ({
  LOCAL: "local",
  invoke: async () => answers.shift() ?? null,
  listen: () => Promise.resolve(() => undefined),
}));

const { boatRow, boatStartingSize, loadBoat, taskState, termsStep } = await import("./cloudBoat");
import type { CloudOrgState, CloudState } from "./cloud";
import type { BoatAccount, BoatState } from "./cloudBoat";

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

const cloud = (orgs: CloudOrgState[], repo: Partial<NonNullable<CloudState["repo"]>> = {}): CloudState => ({
  signedIn: true,
  sizes: [],
  defaultSize: "4cpu-8gb",
  lastSize: null,
  lastBoatSize: null,
  orgs,
  repo: { slug: "plorigo/wain", owner: "plorigo", orgIds: orgs.map((o) => o.id), refused: null, ...repo },
});

const account = (over: Partial<BoatAccount> = {}): BoatAccount => ({
  way: "key",
  account: { id: "a1", name: "plorigo-boat" },
  broken: null,
  unreachable: false,
  checkedAt: null,
  connectedAt: "2026-12-01T00:00:00Z",
  sizes: ["2cpu-4gb", "4cpu-8gb"],
  tasks: [],
  ...over,
});
const boat = (over: Partial<BoatAccount> | null = {}, rest: Partial<BoatState> = {}): BoatState => ({
  signIn: true,
  available: true,
  boat: over && account(over),
  ...rest,
});

describe("boatRow", () => {
  it("draws nothing until a Boat is connected and tasks there are set up", () => {
    expect(boatRow(null, cloud([org()])).kind).toBe("hidden");
    expect(boatRow(boat(null), cloud([org()])).kind).toBe("hidden");
    expect(boatRow(boat({}, { available: false }), cloud([org()])).kind).toBe("hidden");
  });

  it("draws nothing where no org of the reader's reaches the repo on GitHub", () => {
    expect(boatRow(boat(), cloud([org()], { orgIds: [] })).kind).toBe("hidden");
    expect(boatRow(boat(), cloud([org()], { refused: { code: "no_org", message: "Connect plorigo's GitHub" } })).kind).toBe("hidden");
    expect(boatRow(boat(), { ...cloud([org()]), signedIn: false }).kind).toBe("hidden");
  });

  it("is ready on an org Cloud refuses, since Boat bills nothing to it", () => {
    const noPlan = org({ refused: { code: "no_plan", message: "No plan on Plorigo" } });
    expect(boatRow(boat(), cloud([noPlan]))).toMatchObject({ kind: "ready", org: { id: "o1" }, sizes: ["2cpu-4gb", "4cpu-8gb"] });
  });

  it("clones through the remembered payer where several orgs hold the repo", () => {
    const two = [org(), org({ id: "o2", name: "Chatale AI" })];
    expect(boatRow(boat(), cloud(two, { payer: "o2" }))).toMatchObject({ kind: "ready", org: { id: "o2" } });
    expect(boatRow(boat(), cloud(two))).toMatchObject({ kind: "ready", org: { id: "o1" } });
  });

  it("greys with Fix where only connecting again helps, and without where Boat is down", () => {
    const refused = { reason: "key_refused" as const, message: "Boat refused the key. It may have been revoked." };
    expect(boatRow(boat({ broken: refused, sizes: null }), cloud([org()]))).toEqual({ kind: "greyed", reason: refused.message, fix: true });
    expect(boatRow(boat({ unreachable: true, sizes: null }), cloud([org()]))).toEqual({
      kind: "greyed",
      reason: "Couldn't reach Boat",
      fix: false,
    });
    expect(boatRow(boat({ sizes: [] }), cloud([org()]))).toMatchObject({ kind: "greyed", fix: false });
  });
});

describe("boatStartingSize", () => {
  it("starts on the Boat's last size, then Cloud's default, where Boat offers it", () => {
    expect(boatStartingSize({ ...cloud([org()]), lastBoatSize: "2cpu-4gb", lastSize: "8cpu-16gb" }, ["2cpu-4gb", "4cpu-8gb"])).toBe("2cpu-4gb");
    expect(boatStartingSize(cloud([org()]), ["2cpu-4gb", "4cpu-8gb"])).toBe("4cpu-8gb");
    expect(boatStartingSize({ ...cloud([org()]), lastBoatSize: "8cpu-16gb" }, ["2cpu-4gb"])).toBe("2cpu-4gb");
  });
});

describe("termsStep", () => {
  const terms = (accepted: boolean) => ({ terms: { version: "2026-12-04", accepted } });
  it("asks only where the reader hasn't accepted the version in force", () => {
    expect(termsStep(boat(null, terms(true)))).toBe(null);
    expect(termsStep(boat(null))).toBe(null);
    expect(termsStep(boat(null, terms(false)))).toBe("accept");
  });
  it("says the terms changed to a reader already connected", () => {
    expect(termsStep(boat({}, terms(false)))).toBe("changed");
    expect(termsStep(boat({ broken: { reason: "key_refused", message: "" } }, terms(false)))).toBe("changed");
  });
});

describe("taskState", () => {
  it("names a machine's state as the Remove dialog does", () => {
    expect([taskState("awake"), taskState("paused"), taskState("saved")]).toEqual(["Awake", "Paused", "Saved"]);
  });
});

describe("loadBoat", () => {
  it("answers what it read, and the held answer while that is fresh", async () => {
    const none: BoatState = { signIn: false, available: true, boat: null };
    const some: BoatState = { ...none, signIn: true };
    answers.push(none, some);
    expect(await loadBoat(true)).toEqual(none);
    expect(await loadBoat()).toEqual(none);
    expect(await loadBoat(true)).toEqual(some);
  });
});
