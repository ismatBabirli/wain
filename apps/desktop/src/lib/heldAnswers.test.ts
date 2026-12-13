import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  connected: new Set<string>(),
  calls: [] as [string, unknown, string][],
  failWith: null as string | null,
  resumed: [] as string[],
}));

vi.mock("@/lib/transport", () => ({
  LOCAL: "local",
  serverOfSession: () => "box",
  invoke: async (cmd: string, args: Record<string, unknown>, server = "local") => {
    mock.calls.push([cmd, args, server]);
    if (mock.failWith) throw new Error(mock.failWith);
    return null;
  },
}));

vi.mock("@/lib/servers", () => ({
  serverConnected: (id: string) => mock.connected.has(id),
  subscribeServers: () => () => {},
}));

vi.mock("@/lib/boat", () => ({
  boatAsleepById: () => true,
  resumeBoat: async (id: string) => {
    mock.resumed.push(id);
  },
}));

const { answerCard, answerHeld, answerSecretCard, closingPayloads, flush, onHeldClose, resetHeld, unreached } =
  await import("@/lib/heldAnswers");

const secretCard = { kind: "secret" as const, sessionId: "s1", requests: [{ requestId: "r1", name: "GH_TOKEN" }] };

beforeEach(() => {
  mock.connected.clear();
  mock.calls.length = 0;
  mock.failWith = null;
  mock.resumed.length = 0;
  resetHeld();
});

describe("closingPayloads", () => {
  it("closes a permission card as an automatic decision", () => {
    expect(closingPayloads({ kind: "permission", sessionId: "s1", requestId: "r1" })).toEqual([
      { type: "permission_decided", requestId: "r1", toolUseId: "", behavior: "deny", label: "", automatic: true },
    ]);
  });

  it("withdraws a secret card's asks", () => {
    expect(closingPayloads(secretCard)).toEqual([
      { type: "secret_answered", requestId: "r1", name: "GH_TOKEN", outcome: "withdrawn" },
    ]);
  });
});

describe("unreached", () => {
  it("reads only a carrier failure", () => {
    expect(unreached("box is not connected")).toBe(true);
    expect(unreached("connection closed before the server answered")).toBe(true);
    expect(unreached("no pending permission request r1")).toBe(false);
  });
});

describe("answerCard", () => {
  it("sends at once while its server is up", async () => {
    mock.connected.add("box");
    await answerCard("respond_permission", { sessionId: "s1" }, { kind: "permission", sessionId: "s1", requestId: "r1" });
    expect(mock.calls).toEqual([["respond_permission", { sessionId: "s1" }, "box"]]);
    expect(answerHeld("r1")).toBe(false);
  });

  it("holds and closes the card while its server is down, then flushes on reconnect", async () => {
    const closed: string[] = [];
    const off = onHeldClose((e) => closed.push(e.payload.type));
    await answerCard("respond_permission", { sessionId: "s1" }, { kind: "permission", sessionId: "s1", requestId: "r1" });
    expect(mock.calls).toEqual([]);
    expect(answerHeld("r1")).toBe(true);
    expect(closed).toEqual(["permission_decided"]);
    off();

    mock.connected.add("box");
    await flush("box");
    expect(mock.calls).toEqual([["respond_permission", { sessionId: "s1" }, "box"]]);
    expect(answerHeld("r1")).toBe(false);
  });

  it("holds after a carrier failure but not after a refusal", async () => {
    mock.connected.add("box");
    mock.failWith = "box is not connected";
    await answerCard("respond_permission", { sessionId: "s1" }, { kind: "permission", sessionId: "s1", requestId: "r1" });
    expect(answerHeld("r1")).toBe(true);
    resetHeld();

    mock.failWith = "no pending permission request r1";
    await expect(
      answerCard("respond_permission", { sessionId: "s1" }, { kind: "permission", sessionId: "s1", requestId: "r2" }),
    ).rejects.toThrow("no pending permission request r1");
    expect(answerHeld("r2")).toBe(false);
  });
});

describe("answerSecretCard", () => {
  it("holds a decline like any answer", async () => {
    await answerSecretCard("answer_secret_request", { sessionId: "s1" }, secretCard, true);
    expect(answerHeld("r1")).toBe(true);
    expect(mock.resumed).toEqual([]);
  });

  it("wakes a sleeping machine before sending a value", async () => {
    await answerSecretCard("answer_secret_request", { sessionId: "s1", value: "x" }, secretCard, false);
    expect(mock.resumed).toEqual(["box"]);
    expect(mock.calls).toEqual([["answer_secret_request", { sessionId: "s1", value: "x" }, "box"]]);
    expect(answerHeld("r1")).toBe(false);
  });
});
