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
    } else if (cmd === "set_bot_group") {
      const ids = args.ids as string[];
      mock.held.set(server, list.map((b) => (ids.includes(b.id) ? { ...b, group: (args.group as string) ?? undefined } : b)));
    }
    mock.changed(server);
    return null;
  },
}));

vi.mock("@/lib/servers", () => ({
  remoteServers: () => [{ id: "box", on: true, botGroups: true }],
  subscribeServers: () => () => {},
}));

const { botSections, botsOf, inOrder, moveBot, moveBotGroup, refreshBots } = await import("@/lib/bots");

const bot = (id: string, order: number, group?: string): Bot => ({
  id,
  name: id,
  path: id.startsWith("r") ? `box:/bots/${id}` : `/bots/${id}`,
  created: "",
  order,
  group,
});

/// The sidebar's runs as the store now draws them.
const drawn = () =>
  botSections(inOrder([...(botsOf("local") ?? []), ...(botsOf("box") ?? [])]), (b) => b).map((s) => [
    s.name,
    s.items.map((b) => b.id),
  ]);
const writes = () => mock.calls.filter(([, cmd]) => cmd !== "list_bots");
const at = (server: string, id: string) => botsOf(server)?.find((b) => b.id === id);

beforeEach(async () => {
  // Drawn: u (This Mac); Wain (l1 here, r1 on box); Jango (r2 on box).
  mock.held.set("local", [bot("u", 0), bot("l1", 1, "Wain")]);
  mock.held.set("box", [bot("r1", 2, "Wain"), bot("r2", 3, "Jango")]);
  mock.refusing.clear();
  mock.changed = (server) => void refreshBots(server);
  await refreshBots("local");
  await refreshBots("box");
  mock.calls.length = 0;
});

describe("dragging a bot into another group", () => {
  it("files it on its own server, then tells each server its own bots' places", async () => {
    const r2 = at("box", "r2")!;
    expect(await moveBot(r2, 1, "Wain")).toBe(true);
    expect(drawn()).toEqual([
      [null, ["u"]],
      ["Wain", ["l1", "r2", "r1"]],
    ]);
    expect(writes()).toEqual([
      ["box", "set_bot_group", { ids: ["r2"], group: "Wain" }],
      ["box", "set_bot_order", { places: { r2: 2, r1: 3 } }],
    ]);
    expect(at("box", "r2")).toMatchObject({ group: "Wain", order: 2 });
  });

  it("reads a server once after both writes, never between them", async () => {
    let groupLanded = false;
    mock.changed = (server) => {
      // The read a `bots_changed` asks for, between the group and the order.
      if (!groupLanded) {
        groupLanded = true;
        void refreshBots(server);
      }
    };
    await moveBot(at("box", "r2")!, 1, "Wain");
    expect(mock.calls.map(([server, cmd]) => `${server} ${cmd}`)).toEqual([
      "box set_bot_group",
      "box set_bot_order",
      "box list_bots",
    ]);
    expect(drawn()[1]).toEqual(["Wain", ["l1", "r2", "r1"]]);
  });

  it("ungroups it when dropped among the ungrouped bots", async () => {
    await moveBot(at("local", "l1")!, 0, null);
    expect(drawn()).toEqual([
      [null, ["l1", "u"]],
      ["Wain", ["r1"]],
      ["Jango", ["r2"]],
    ]);
    expect(writes()[0]).toEqual(["local", "set_bot_group", { ids: ["l1"], group: null }]);
  });

  it("puts the bot back where it was when its server refuses the group", async () => {
    mock.refusing.add("set_bot_group");
    expect(await moveBot(at("box", "r2")!, 0, "Wain")).toBe(false);
    // Its order was never sent, and the server's own list is drawn again.
    expect(writes().map(([server, cmd]) => `${server} ${cmd}`)).not.toContain("box set_bot_order");
    expect(mock.calls).toContainEqual(["box", "list_bots", {}]);
    expect(at("box", "r2")).toMatchObject({ group: "Jango", order: 3 });
    expect(drawn().at(-1)).toEqual(["Jango", ["r2"]]);
  });
});

describe("dragging a group's header", () => {
  it("writes each server only its own bots' new places", async () => {
    expect(await moveBotGroup("jango", 1)).toBe(true);
    expect(drawn()).toEqual([
      [null, ["u"]],
      ["Jango", ["r2"]],
      ["Wain", ["l1", "r1"]],
    ]);
    expect(writes()).toEqual([
      ["local", "set_bot_order", { places: { l1: 2 } }],
      ["box", "set_bot_order", { places: { r2: 1, r1: 3 } }],
    ]);
  });

  it("reads a server that refuses again, and keeps the others' writes", async () => {
    mock.refusing.add("set_bot_order");
    expect(await moveBotGroup("jango", 1)).toBe(false);
    // Both servers refused here, so both are read back as they were.
    expect(drawn()).toEqual([
      [null, ["u"]],
      ["Wain", ["l1", "r1"]],
      ["Jango", ["r2"]],
    ]);
    expect(mock.calls.filter(([, cmd]) => cmd === "list_bots").map(([server]) => server).sort()).toEqual(["box", "local"]);
  });
});
