import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => null, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

const bots = await import("./cloudBots");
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
  bots: true,
  ...over,
});

const state = (orgs: CloudOrgState[], over: Partial<CloudState> = {}): CloudState => ({
  signedIn: true,
  sizes: [
    { id: "2cpu-4gb", name: "Small", vcpu: 2, memoryGb: 4, perHourCents: 5 },
    { id: "4cpu-8gb", name: "Medium", vcpu: 4, memoryGb: 8, perHourCents: 10 },
    { id: "8cpu-16gb", name: "Large", vcpu: 8, memoryGb: 16, perHourCents: 20 },
  ],
  defaultSize: "4cpu-8gb",
  lastSize: null,
  orgs,
  repo: null,
  ...over,
});

describe("who may pay for a bot on Cloud", () => {
  it("refuses an org off Plus or Pro in the picker's words, and an org the site refused in its own", () => {
    expect(bots.botRefusal(org())).toBeNull();
    expect(bots.botRefusal(org({ bots: false }))).toBe("Bots on Cloud need Plus or Pro");
    expect(bots.botRefusal(org({ refused: { code: "no_credit", message: "Plorigo is out of Cloud time." } }))).toBe(
      "Plorigo is out of Cloud time.",
    );
  });

  it("draws no Cloud choice for a site without bots on Cloud, or signed out", () => {
    expect(bots.botCloudShown(state([org()]))).toBe(true);
    expect(bots.botCloudShown(state([org({ bots: undefined })]))).toBe(false);
    expect(bots.botCloudShown(state([org()], { signedIn: false }))).toBe(false);
    expect(bots.botCloudShown(null)).toBe(false);
  });

  it("bills the first org that can pay, and draws a free one greyed", () => {
    const free = org({ id: "o2", name: "Side", bots: false });
    expect(bots.botPayer(state([free, org()]))?.id).toBe("o1");
    expect(bots.botPayer(state([free]))).toBeNull();
  });

  it("starts at the org's size for bots, falling back to the default where its plan stops short", () => {
    expect(bots.botStartSize(state([]), org({ botSize: "8cpu-16gb" }))).toBe("8cpu-16gb");
    expect(bots.botStartSize(state([]), org())).toBe("4cpu-8gb");
    expect(bots.botStartSize(state([]), org({ botSize: "8cpu-16gb", blocked: { "8cpu-16gb": "Pro" } }))).toBe("4cpu-8gb");
  });
});

describe("a bot's start", () => {
  it("closes each step as the next begins, and times it", () => {
    bots.beginBotStart({ key: "k", name: "Designer", avatar: null, harness: "claude_code" }, 1000);
    bots.setBotStep("k", "copy", 10_000);
    bots.setBotStep("k", "agent", 14_000);
    const start = bots.botStart("k")!;
    expect(start.step).toBe("agent");
    expect(start.ended).toEqual({ machine: 10_000, copy: 14_000 });
    expect(start.began).toEqual({ machine: 1000, copy: 10_000, agent: 14_000 });
    bots.endBotStart("k");
  });

  it("keeps every message sent meanwhile, through a failure and its retry", () => {
    bots.beginBotStart({ key: "k", name: "Designer", avatar: null, harness: "claude_code" }, 1000);
    bots.holdBotMessage("k", "Hi Designer.");
    bots.holdBotMessage("k", "Start with the settings cards.");
    bots.failBotStart("k", "Its Cloud machine started but never answered.");
    expect(bots.botStart("k")?.error).toBe("Its Cloud machine started but never answered.");
    bots.beginBotStart({ key: "k", name: "Designer", avatar: null, harness: "claude_code" }, 5000);
    const again = bots.botStart("k")!;
    expect([again.error, again.step, again.startedAt]).toEqual([null, "machine", 1000]);
    expect(bots.endBotStart("k")?.held).toBe("Hi Designer.\n\nStart with the settings cards.");
    expect(bots.botStart("k")).toBeUndefined();
  });
});

describe("its machine's lines", () => {
  it("shortens a deletion to what happened in the sidebar, and keeps every other line whole", () => {
    expect(
      bots.lineGlimpse({
        kind: "deleted",
        text: "Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days.",
      }),
    ).toBe("Designer's Cloud machine was deleted on 31 Jan");
    expect(bots.lineGlimpse({ kind: "needs_plan", text: "Plorigo is on Free. Bots on Cloud need Plus or Pro." })).toBe(
      "Plorigo is on Free. Bots on Cloud need Plus or Pro.",
    );
  });

  it("knows Wain Cloud's lines in a chat by the site's words, and leaves every other notice plain", () => {
    expect(bots.cloudLineKind("Waiting for a free Cloud machine")).toBe("waiting");
    expect(bots.cloudLineKind("Skipped: Plorigo is out of Cloud time.")).toBe("skipped");
    expect(bots.cloudLineKind("Plorigo is on Free. Bots on Cloud need Plus or Pro.")).toBe("info");
    expect(bots.cloudLineKind("Plorigo is out of Cloud time.")).toBe("info");
    expect(bots.cloudLineKind("Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan.")).toBe("deletes");
    expect(bots.cloudLineKind("Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days.")).toBe("deleted");
    expect(bots.cloudLineKind("Compacted the conversation.")).toBeNull();
  });

  it("names a machine's phase on the Bots card, and none once it is deleted", () => {
    expect(bots.botPhase({ phase: "awake", line: null })).toBe("Awake");
    expect(bots.botPhase({ phase: "paused", line: { kind: "deletes", text: "…" } })).toBe("Paused");
    expect(bots.botPhase({ phase: "deleted", line: null })).toBeNull();
    expect(bots.botPhase({ phase: "paused", line: { kind: "deleted", text: "…" } })).toBeNull();
  });
});
