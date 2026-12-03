import { describe, expect, it } from "vitest";

import {
  botAt,
  botBrowser,
  botChat,
  botNamed,
  botSections,
  botSession,
  botSlots,
  drawnBots,
  dropTarget,
  greetingOf,
  groupKey,
  groupNameProblem,
  inBotTree,
  inOrder,
  placesAfterGroupMove,
  placesAfterMove,
  previewLine,
  shortName,
  shortNames,
} from "@/lib/bots";
import type { Bot, SessionIndexItem } from "@/types/events";

const bot: Bot = { id: "b", name: "Ops", path: "/h/bots/b", created: "" };

const item = (sessionId: string, extra: Partial<SessionIndexItem> = {}) =>
  ({
    sessionId,
    cwd: "/h/bots/b",
    archived: false,
    created: "2026-11-01T00:00:00Z",
    ...extra,
  }) as SessionIndexItem;

describe("greetingOf", () => {
  it("draws the server's greeting, else an older server's welcome alone", () => {
    const asks = ["Hi!", "What should I call you?"];
    expect(greetingOf({ ...bot, welcome: "old", greeting: asks })).toEqual(asks);
    expect(greetingOf({ ...bot, welcome: "Hi Morgan!" })).toEqual(["Hi Morgan!"]);
    expect(greetingOf(bot)).toEqual([]);
  });
});

describe("botNamed", () => {
  const twin = (id: string, name: string): Bot => ({ ...bot, id, name });
  const list = [bot, twin("r", "Research"), twin("t1", "Twin"), twin("t2", "twin")];

  it("finds a bot by id or by its name in any case, as `wain bot send` does", () => {
    expect(botNamed(list, "ops")).toBe(bot);
    expect(botNamed(list, "r")?.name).toBe("Research");
    expect(botNamed(list, "nobody")).toBeUndefined();
  });

  it("names no bot where two share the name", () => {
    expect(botNamed(list, "Twin")).toBeUndefined();
  });
});

describe("botAt", () => {
  it("matches the bot's folder with or without a trailing slash", () => {
    expect(botAt([bot], "/h/bots/b/")).toBe(bot);
    expect(botAt([bot], "/h/bots/bb")).toBeUndefined();
  });
});

describe("previewLine", () => {
  it("flattens a reply to one plain line", () => {
    expect(previewLine("**Done.** See [the PR](https://x/1).\n\n```sh\nls\n```\nNext?")).toBe(
      "Done. See the PR. Next?",
    );
  });

  it("drops heading marks and keeps a PR number", () => {
    expect(previewLine("## Status\n> Opened #908.")).toBe("Status Opened #908.");
    expect(previewLine("#917 conflicts with main.")).toBe("#917 conflicts with main.");
    expect(previewLine("Both changed `parse_args`.")).toBe("Both changed parse_args.");
  });

  it("reads an issue link as its label", () => {
    expect(
      previewLine(
        "[#84](https://github.com/acme/android/pull/84) is blocked.\nSo are [Android #84](https://github.com/acme/android/pull/84) and [PLO-637 App Attest](https://linear.app/acme/issue/PLO-637/app-attest).",
      ),
    ).toBe("#84 is blocked. So are Android #84 and PLO-637 App Attest.");
  });
});

describe("inBotTree", () => {
  it("holds the bot's chat and everything under it, nothing else", () => {
    const items = [
      item("chat"),
      item("child", { cwd: "/repo/wt", parentSessionId: "chat" }),
      item("grand", { cwd: "/repo/wt2", parentSessionId: "child" }),
      item("other", { cwd: "/repo" }),
    ];
    expect(inBotTree([bot], items, "grand")).toBe(true);
    expect(inBotTree([bot], items, "other")).toBe(false);
  });

  it("crosses a settled parent through the adoption", () => {
    const items = [
      item("chat"),
      item("sub", { cwd: "/repo/wt2", parentSessionId: "settled", adoptedBy: "chat" }),
    ];
    expect(inBotTree([bot], items, "sub")).toBe(true);
  });
});

describe("botBrowser", () => {
  it("is the chat's oldest session across an agent switch, and never a task's", () => {
    const items = [
      item("chat", { created: "2026-11-01T00:00:00Z" }),
      // A switch to another agent: a newer session in the same folder.
      item("switched", { created: "2026-11-02T00:00:00Z" }),
      item("task", { cwd: "/repo/wt", parentSessionId: "switched" }),
      item("other", { cwd: "/repo" }),
    ];
    expect(botBrowser([bot], items, "task")).toBeUndefined();
    expect(botBrowser([bot], items, "switched")).toBe("chat");
    expect(botBrowser([bot], items, "other")).toBeUndefined();
  });
});

describe("botSession", () => {
  it("is the newest unsettled session in the bot's folder", () => {
    const items = [
      item("old", { created: "2026-11-01T00:00:00Z" }),
      item("new", { created: "2026-11-02T00:00:00Z" }),
      item("settled", { created: "2026-11-03T00:00:00Z", archived: true }),
      item("elsewhere", { cwd: "/repo", created: "2026-11-04T00:00:00Z" }),
    ];
    expect(botSession(items, bot)?.sessionId).toBe("new");
  });

  it("is nothing for a bot whose chat was started fresh", () => {
    expect(botSession([item("gone", { archived: true })], bot)).toBeUndefined();
  });
});

describe("botChat", () => {
  it("is every unsettled session in the bot's folder, oldest first", () => {
    const items = [
      item("codex", { created: "2026-11-02T00:00:00Z" }),
      item("claude", { created: "2026-11-01T00:00:00Z" }),
      item("settled", { created: "2026-10-01T00:00:00Z", archived: true }),
      item("elsewhere", { cwd: "/repo" }),
    ];
    expect(botChat(items, bot).map((i) => i.sessionId)).toEqual(["claude", "codex"]);
  });
});

describe("inOrder", () => {
  const bot = (id: string, order?: number): Bot => ({ id, name: id, path: `/b/${id}`, created: "", order });

  it("puts placed bots first by place, then the rest as listed", () => {
    const list = [bot("new"), bot("b", 1), bot("old"), bot("a", 0)];
    expect(inOrder(list).map((b) => b.id)).toEqual(["a", "b", "new", "old"]);
  });

  it("gives every bot its place after a move", () => {
    const list = [bot("a"), bot("b"), bot("c")];
    expect([...placesAfterMove(list, list[2], 0)]).toEqual([["c", 0], ["a", 1], ["b", 2]]);
    expect([...placesAfterMove(list, list[0], 2)]).toEqual([["b", 0], ["c", 1], ["a", 2]]);
  });
});

describe("bot groups", () => {
  const bot = (id: string, group?: string): Bot => ({ id, name: id, path: `/b/${id}`, created: "", group });
  const ids = (list: readonly Bot[]) => list.map((b) => b.id);

  it("draws the ungrouped bots first, then each group where its first bot sits", () => {
    const list = [bot("w1", "Wain"), bot("u1"), bot("c1", "Chatale AI"), bot("w2", " wain "), bot("u2")];
    const sections = botSections(list, (b) => b);
    expect(sections.map((s) => [s.name, ids(s.items)])).toEqual([
      [null, ["u1", "u2"]],
      ["Wain", ["w1", "w2"]],
      ["Chatale AI", ["c1"]],
    ]);
    expect(sections.map((s) => s.key)).toEqual([null, "wain", "chatale ai"]);
  });

  it("leaves out an empty ungrouped run, and reads a blank group as none", () => {
    expect(botSections([bot("a", "Ops")], (b) => b).map((s) => s.key)).toEqual(["ops"]);
    expect(groupKey("  ")).toBeNull();
    expect(groupKey(undefined)).toBeNull();
  });

  it("walks the drawn order and skips a collapsed group's bots", () => {
    const list = [bot("w1", "Wain"), bot("u1"), bot("c1", "Chatale AI"), bot("w2", "Wain"), bot("c2", "Chatale AI")];
    expect(ids(drawnBots(list, (b) => b, []))).toEqual(["u1", "w1", "w2", "c1", "c2"]);
    expect(ids(drawnBots(list, (b) => b, ["wain"]))).toEqual(["u1", "c1", "c2"]);
  });

  it("moves a bot within its group and keeps every group where it was", () => {
    // Drawn: u, then Wain (a1, a2), then Jango (b1, b2).
    const list = [bot("a1", "Wain"), bot("b1", "Jango"), bot("a2", "Wain"), bot("b2", "Jango"), bot("u")];
    const places = placesAfterMove(list, list[0], 1);
    const after = inOrder(list.map((b) => ({ ...b, order: places.get(b.id) })));
    expect(botSections(after, (b) => b).map((s) => [s.key, ids(s.items)])).toEqual([
      [null, ["u"]],
      ["wain", ["a2", "a1"]],
      ["jango", ["b1", "b2"]],
    ]);
  });

  const drawn = (list: readonly Bot[], places: Map<string, number>, group?: [string, string | undefined]) =>
    botSections(
      inOrder(list.map((b) => ({ ...b, order: places.get(b.id), group: b.id === group?.[0] ? group[1] : b.group }))),
      (b) => b,
    ).map((s) => [s.key, ids(s.items)]);

  it("moves a bot into another group at its place, and its old group stays where it was", () => {
    // Drawn: Wain (a1, a2), then Jango (b1). Wain's first bot leaves it.
    const list = [bot("a1", "Wain"), bot("b1", "Jango"), bot("a2", "Wain")];
    expect(drawn(list, placesAfterMove(list, list[0], 1, "Jango"), ["a1", "Jango"])).toEqual([
      ["wain", ["a2"]],
      ["jango", ["b1", "a1"]],
    ]);
  });

  it("ungroups a bot onto the front of the list, with no ungrouped run before it", () => {
    const list = [bot("a1", "Wain"), bot("b1", "Jango")];
    expect(drawn(list, placesAfterMove(list, list[1], 0, null), ["b1", undefined])).toEqual([
      [null, ["b1"]],
      ["wain", ["a1"]],
    ]);
  });

  it("moves a whole group, its bots kept in order, below the ungrouped run", () => {
    const list = [bot("u"), bot("a1", "Wain"), bot("a2", "Wain"), bot("b1", "Jango"), bot("c1", "Chatale AI")];
    expect(drawn(list, placesAfterGroupMove(list, "chatale ai", 1))).toEqual([
      [null, ["u"]],
      ["chatale ai", ["c1"]],
      ["wain", ["a1", "a2"]],
      ["jango", ["b1"]],
    ]);
    expect(drawn(list, placesAfterGroupMove(list, "wain", 3))).toEqual([
      [null, ["u"]],
      ["jango", ["b1"]],
      ["chatale ai", ["c1"]],
      ["wain", ["a1", "a2"]],
    ]);
  });
});

describe("dropTarget", () => {
  const bot = (id: string, group?: string): Bot => ({ id, name: id, path: `/b/${id}`, created: "", group });
  // Drawn: u1; Wain (w1, w2); Chatale AI, collapsed over c1; Jango (j1).
  const list = [bot("u1"), bot("w1", "Wain"), bot("w2", "Wain"), bot("c1", "Chatale AI"), bot("j1", "Jango")];
  const slots = botSlots(botSections(list, (b) => b), ["chatale ai"]);
  const at = (id: string) => slots.findIndex((s) => s.item?.id === id);

  it("passes over every header and the drawn bots, a collapsed group's header alone", () => {
    expect(slots.map((s) => s.item?.id ?? `[${s.section.name}]`)).toEqual([
      "u1", "[Wain]", "w1", "w2", "[Chatale AI]", "[Jango]", "j1",
    ]);
  });

  it("lands a bot in the group whose header is nearest above it, at the bots between", () => {
    expect(dropTarget(slots, at("j1"), 3)).toEqual({ group: "Wain", place: 1 });
    expect(dropTarget(slots, at("w1"), 6)).toEqual({ group: "Jango", place: 1 });
    expect(dropTarget(slots, at("u1"), 1)).toEqual({ group: "Wain", place: 0 });
    expect(dropTarget(slots, at("w2"), 2)).toEqual({ group: "Wain", place: 0 });
  });

  it("ungroups a bot dropped above every header, and files one under a collapsed group's first", () => {
    expect(dropTarget(slots, at("j1"), 1)).toEqual({ group: null, place: 1 });
    expect(dropTarget(slots, at("w1"), 4)).toEqual({ group: "Chatale AI", place: 0 });
    const grouped = botSlots(botSections(list.slice(1), (b) => b), []);
    expect(dropTarget(grouped, grouped.length - 1, 0)).toEqual({ group: null, place: 0 });
  });

  it("is the bot's place in the whole list where nothing is grouped", () => {
    const flat = botSlots(botSections([bot("a"), bot("b"), bot("c")], (b) => b), []);
    expect(dropTarget(flat, 2, 0)).toEqual({ group: null, place: 0 });
    expect(dropTarget(flat, 0, 2)).toEqual({ group: null, place: 2 });
  });
});

describe("groupNameProblem", () => {
  const groups = ["Wain", "Chatale AI"];

  it("refuses a blank name and another group's in any case", () => {
    expect(groupNameProblem("  ", groups)).toBe("A group needs a name.");
    expect(groupNameProblem("chatale ai ", groups)).toBe("Chatale AI is already a group.");
    expect(groupNameProblem("Jango AI", groups)).toBeNull();
  });

  it("lets a rename keep its own name in another case", () => {
    expect(groupNameProblem("WAIN", groups, "wain")).toBeNull();
    expect(groupNameProblem("Wain", groups, "chatale ai")).toBe("Wain is already a group.");
  });
});

describe("shortName", () => {
  it("takes the group's name and a separator off the front", () => {
    expect(shortName("Wain: Senior Engineer", "Wain")).toBe("Senior Engineer");
    expect(shortName("Wain Manager", "Wain")).toBe("Manager");
    expect(shortName("chatale ai - Engineer", "Chatale AI")).toBe("Engineer");
    expect(shortName("Jango·QA", "Jango")).toBe("QA");
  });

  it("keeps the whole name where the group is not a word at its start, or nothing is left", () => {
    expect(shortName("Wainwright", "Wain")).toBe("Wainwright");
    expect(shortName("Research", "Wain")).toBe("Research");
    expect(shortName("Wain", "Wain")).toBe("Wain");
    expect(shortName("Wain: ", "Wain")).toBe("Wain: ");
  });

  it("keeps the whole names of two that would read alike", () => {
    expect(shortNames(["Wain: QA", "QA", "Wain Manager"], "Wain")).toEqual(["Wain: QA", "QA", "Manager"]);
    expect(shortNames(["Wain: Designer", "Wain: Engineer"], "Wain")).toEqual(["Designer", "Engineer"]);
  });
});
