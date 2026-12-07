import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/types/events";

// Two servers, This Mac and `box`, each holding its own bots as the server
// does: a write changes its list and announces `bots_changed`, which the
// store answers by reading that server again. `refusing` answers a command
// the way a server from before it does.
const mock = vi.hoisted(() => ({
  held: new Map<string, Bot[]>(),
  calls: [] as [string, string, unknown][],
  refusing: new Set<string>(),
  changed: (_server: string) => {},
}));

vi.mock("@/lib/transport", () => ({
  LOCAL: "local",
  serverOfPath: (path: string) => (path.startsWith("box:") ? "box" : "local"),
  serverOfSession: () => "local",
  listen: async () => () => {},
  invoke: async (cmd: string, args: Record<string, unknown> = {}, server = "local") => {
    mock.calls.push([server, cmd, args]);
    if (mock.refusing.has(cmd)) throw new Error(`unknown command: ${cmd}`);
    const list = mock.held.get(server) ?? [];
    if (cmd === "list_bots") return list.map((b) => ({ ...b }));
    if (cmd === "set_bot_order") {
      const places = args.places as Record<string, number>;
      mock.held.set(server, list.map((b) => (b.id in places ? { ...b, order: places[b.id] } : b)));
    } else if (cmd === "set_bot_space") {
      mock.held.set(server, list.map((b) => (args.id === b.id ? { ...b, space: args.space as string | null } : b)));
    }
    mock.changed(server);
    return null;
  },
}));

vi.mock("@/lib/servers", () => ({
  remoteServers: () => [{ id: "box", on: true, botSpaces: true }],
  subscribeServers: () => () => {},
}));

const { botInSpace, botsOf, inOrder, moveBot, refreshBots, setBotSpace } = await import("@/lib/bots");

const bot = (id: string, order: number, space?: string): Bot => ({
  id,
  name: id,
  path: id.startsWith("r") ? `box:/bots/${id}` : `/bots/${id}`,
  created: "",
  order,
  space,
});

const drawn = () => inOrder([...(botsOf("local") ?? []), ...(botsOf("box") ?? [])]);
const writes = () => mock.calls.filter(([, cmd]) => cmd !== "list_bots");
const at = (server: string, id: string) => botsOf(server)?.find((b) => b.id === id);

beforeEach(async () => {
  mock.held.set("local", [bot("u", 0), bot("l1", 1, "Wain")]);
  mock.held.set("box", [bot("r1", 2, "Wain"), bot("r2", 3, "Jango")]);
  mock.refusing.clear();
  mock.changed = (server) => void refreshBots(server);
  await refreshBots("local");
  await refreshBots("box");
  mock.calls.length = 0;
});

describe("bot spaces across hosts", () => {
  it("moves and clears a paired bot without changing its order or sending a local write", async () => {
    await setBotSpace(at("box", "r1")!, "Jango");
    expect(writes()).toEqual([["box", "set_bot_space", { id: "r1", space: "Jango" }]]);
    expect(drawn().map((b) => b.id)).toEqual(["u", "l1", "r1", "r2"]);
    expect(drawn().filter((b) => botInSpace(b, "Wain")).map((b) => b.id)).toEqual(["l1"]);
    expect(drawn().filter((b) => botInSpace(b, "Jango")).map((b) => b.id)).toEqual(["r1", "r2"]);
    await setBotSpace(at("box", "r1")!, null);
    expect(drawn().filter((b) => botInSpace(b, "Jango")).map((b) => b.id)).toEqual(["r2"]);
    expect(drawn().filter((b) => botInSpace(b, null)).map((b) => b.id)).toEqual(["u", "l1", "r1", "r2"]);
  });

  it("propagates an older peer's refusal and keeps the last read assignment", async () => {
    mock.refusing.add("set_bot_space");
    await expect(setBotSpace(at("box", "r1")!, "Jango")).rejects.toThrow("unknown command");
    expect(at("box", "r1")?.space).toBe("Wain");
  });

  it("reorders across servers and keeps the hidden bot's position", async () => {
    const visible = drawn().filter((b) => botInSpace(b, "Wain"));
    expect(await moveBot(visible, visible[1], 0)).toBe(true);
    expect(drawn().map((b) => b.id)).toEqual(["u", "r1", "l1", "r2"]);
    expect(writes()).toEqual([
      ["local", "set_bot_order", { places: { l1: 2 } }],
      ["box", "set_bot_order", { places: { r1: 1 } }],
    ]);
  });
});
