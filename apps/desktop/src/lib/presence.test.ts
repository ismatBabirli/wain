import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn<(cmd: string, args: unknown, server: string) => Promise<unknown>>(async () => null);
vi.mock("@/lib/transport", () => ({
  invoke: (cmd: string, args: unknown, server: string) => invoke(cmd, args, server),
  listen: () => Promise.resolve(() => undefined),
  onSessionNoted: () => () => undefined,
  serverOfSession: (id: string) => (id.startsWith("vps-") ? "vps" : "local"),
}));
vi.mock("@/lib/focus", () => ({ isWindowFocused: () => true, onFocusChange: () => () => undefined }));

const { due, RENEW_MS, setShownChats, viewedElsewhere } = await import("./presence");
type Said = import("./presence").Said;

const serverOf = (id: string) => (id.startsWith("vps-") ? "vps" : "local");
const said = (entries: [string, Said][]) => new Map(entries);

afterEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async () => null);
  vi.useRealTimers();
});

describe("due", () => {
  it("tells each server only its own chats", () => {
    const out = due(["vps-a", "b", "vps-c"], true, serverOf, said([]), 0);
    expect(Object.fromEntries(out)).toEqual({ vps: ["vps-a", "vps-c"], local: ["b"] });
  });

  it("says nothing new until the lease is due", () => {
    const told = said([["vps", { key: "vps-a", at: 0 }]]);
    expect(due(["vps-a"], true, serverOf, told, RENEW_MS - 1).size).toBe(0);
    expect(due(["vps-a"], true, serverOf, told, RENEW_MS).get("vps")).toEqual(["vps-a"]);
  });

  it("lets go at once when the reader looks away", () => {
    const told = said([["vps", { key: "vps-a", at: 0 }]]);
    expect(due(["vps-a"], false, serverOf, told, 1).get("vps")).toEqual([]);
    expect(due(["b"], true, serverOf, told, 1).get("vps")).toEqual([]);
  });

  it("tells a server holding nothing nothing", () => {
    expect(due(["vps-a"], false, serverOf, said([]), 0).size).toBe(0);
  });
});

describe("setShownChats", () => {
  it("says each server's chats to that server, and lets go of them all", () => {
    setShownChats(["vps-a", "b", null]);
    expect(invoke.mock.calls).toEqual([
      ["set_viewing", { sessions: ["vps-a"] }, "vps"],
      ["set_viewing", { sessions: ["b"] }, "local"],
    ]);
    invoke.mockClear();
    setShownChats([]);
    expect(invoke.mock.calls).toEqual([
      ["set_viewing", { sessions: [] }, "vps"],
      ["set_viewing", { sessions: [] }, "local"],
    ]);
  });

  it("says a list again once it failed to land, but not to a server that cannot hear it", async () => {
    invoke.mockImplementation(async () => Promise.reject("vps is not connected"));
    setShownChats(["vps-a"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    invoke.mockReset();
    invoke.mockImplementation(async () => null);
    setShownChats(["vps-a", "b"]);
    expect(invoke).toHaveBeenCalledWith("set_viewing", { sessions: ["vps-a"] }, "vps");

    invoke.mockImplementation(async () => Promise.reject("unknown command set_viewing"));
    setShownChats(["vps-c"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    invoke.mockClear();
    setShownChats(["vps-c", "b"]);
    expect(invoke).not.toHaveBeenCalledWith("set_viewing", { sessions: ["vps-c"] }, "vps");
    setShownChats([]);
  });
});

describe("viewedElsewhere", () => {
  it("asks the chat's own server", async () => {
    invoke.mockImplementation(async () => true);
    expect(await viewedElsewhere("vps-a")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("viewed_elsewhere", { sessionId: "vps-a" }, "vps");
  });

  it("raises the alert when an older server refuses the question", async () => {
    invoke.mockImplementation(async () => Promise.reject("unknown command viewed_elsewhere"));
    expect(await viewedElsewhere("b")).toBe(false);
  });

  it("raises the alert when the server is slow to answer", async () => {
    vi.useFakeTimers();
    invoke.mockImplementation(() => new Promise(() => {}));
    const held = viewedElsewhere("vps-a");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await held).toBe(false);
  });
});
