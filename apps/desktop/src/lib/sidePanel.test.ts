import { afterEach, describe, expect, it, vi } from "vitest";

import { paneBounds, snapWidth } from "@/lib/resize";
import {
  CHAT_MIN,
  chatFrame,
  legacyWidth,
  openByDefault,
  openFor,
  PANEL_MIN,
  PANEL_WIDTH,
  panelFits,
  pickNewTasks,
  rememberOpen,
  type NewTasksPick,
} from "@/lib/sidePanel";

const T0 = "2026-12-01T10:00:00.000Z";
const T1 = "2026-12-02T10:00:00.000Z";
const before = "2026-11-30T10:00:00.000Z";
const between = "2026-12-01T12:00:00.000Z";
const after = "2026-12-03T10:00:00.000Z";

describe("the side panel's width", () => {
  /// What `useResizable` draws a stored width at, for the panel on a window
  /// `viewport` wide with the sidebar at `sidebar` (0 is shut) and one
  /// conversation beside.
  const floor = (sidebar: number) => CHAT_MIN + chatFrame(sidebar === 0, true);
  const drawn = (stored: number, viewport: number, sidebar = 240) => {
    const { min, max } = paneBounds(PANEL_MIN, viewport, sidebar, floor(sidebar));
    return snapWidth(stored, min, max, PANEL_WIDTH);
  };
  /// The chat's card: the window less the panes and the frame round the card.
  const card = (panel: number, viewport: number, sidebar = 240) =>
    viewport - sidebar - panel - chatFrame(sidebar === 0, true);

  it("opens at 320 where nothing was dragged", () => {
    expect(drawn(PANEL_WIDTH, 1440)).toBe(320);
    expect(drawn(PANEL_WIDTH, 1280)).toBe(320);
  });

  it("is never dragged under 260", () => {
    expect(drawn(100, 1440)).toBe(260);
    expect(drawn(259, 1440)).toBe(260);
  });

  it("never leaves the chat's card under 480", () => {
    for (const viewport of [1000, 1280, 1440, 1920]) {
      for (const sidebar of [0, 56, 240, 400]) {
        if (!panelFits(viewport, sidebar, floor(sidebar))) continue;
        expect(card(drawn(5000, viewport, sidebar), viewport, sidebar)).toBe(CHAT_MIN);
      }
    }
    // Paper's "Panel at widest · chat at 480", on its 1470 window.
    expect(drawn(5000, 1470)).toBe(736);
  });

  it("counts the frame round the chat's card", () => {
    expect(chatFrame(false, false)).toBe(8);
    expect(chatFrame(false, true)).toBe(14);
    expect(chatFrame(true, true)).toBe(22);
  });

  it("narrows before the chat as the window shrinks", () => {
    expect(drawn(400, 1440)).toBe(400);
    expect(drawn(400, 1114)).toBe(380);
    expect(drawn(400, 994)).toBe(260);
  });

  it("steps aside where both floors no longer fit, and comes back after", () => {
    expect(panelFits(994, 240, floor(240))).toBe(true);
    expect(panelFits(993, 240, floor(240))).toBe(false);
    expect(panelFits(993, 0, floor(0))).toBe(true);
    // A split keeps no chat floor.
    expect(panelFits(700, 240, 0)).toBe(true);
  });
});

describe("which per-session width carries on", () => {
  const saved = new Map([
    ["a", 400],
    ["b", 300],
  ]);
  const sessions = [
    { sessionId: "a", modified: T0 },
    { sessionId: "b", modified: T1 },
    { sessionId: "c", modified: after },
  ];

  it("is the shown session's own", () => {
    expect(legacyWidth(saved, sessions, "a")).toBe(400);
  });

  it("else the most recently active session's", () => {
    expect(legacyWidth(saved, sessions, "c")).toBe(300);
    expect(legacyWidth(saved, sessions)).toBe(300);
  });

  it("is none where no session on the index has one", () => {
    expect(legacyWidth(new Map([["gone", 380]]), sessions)).toBeUndefined();
  });
});

describe("Side panel in new tasks", () => {
  const picks: NewTasksPick[] = [
    { at: T0, shown: true },
    { at: T1, shown: false },
  ];

  it("opens a session by the pick in effect when it was created", () => {
    expect(openByDefault(picks, between)).toBe(true);
    expect(openByDefault(picks, after)).toBe(false);
  });

  it("opens a session from before the setting hidden, as every session did", () => {
    expect(openByDefault([{ at: T0, shown: true }], before)).toBe(false);
  });

  it("opens a session not on the index yet by the newest pick", () => {
    expect(openByDefault(picks)).toBe(false);
    expect(openByDefault([{ at: T0, shown: true }])).toBe(true);
    expect(openByDefault([])).toBe(false);
  });

  it("grows by a change only", () => {
    expect(pickNewTasks(picks, false, after)).toEqual(picks);
    expect(pickNewTasks(picks, true, after)).toEqual([...picks, { at: after, shown: true }]);
  });
});

describe("show and hide per session", () => {
  const picks: NewTasksPick[] = [{ at: T0, shown: true }];
  const created = (id: string) => ({ old: before, a: between, b: between })[id];

  it("keeps one session's pick off another", () => {
    const map = rememberOpen({}, "a", false);
    expect(openFor(map, "a", "a", picks, created)).toBe(false);
    expect(openFor(map, "b", "b", picks, created)).toBe(true);
  });

  it("keeps a session's pick when the setting changes", () => {
    const map = rememberOpen({}, "a", true);
    const changed = pickNewTasks(picks, false, T1);
    expect(openFor(map, "a", "a", changed, created)).toBe(true);
    // An untouched session made before the change keeps the old pick too.
    expect(openFor({}, "b", "b", changed, created)).toBe(true);
  });

  it("leaves a session from before the setting hidden", () => {
    expect(openFor({}, "old", "old", picks, created)).toBe(false);
  });

  it("answers a group's key for the focused session until it has its own", () => {
    expect(openFor({}, "group:g", "a", picks, created)).toBe(true);
    expect(openFor({ a: false }, "group:g", "a", picks, created)).toBe(false);
    expect(openFor({ "group:g": true, a: false }, "group:g", "a", picks, created)).toBe(true);
  });

  it("moves a written key to the newest place and drops the oldest past the cap", () => {
    let map = rememberOpen({}, "a", true, 2);
    map = rememberOpen(map, "b", true, 2);
    map = rememberOpen(map, "a", false, 2);
    expect(Object.keys(map)).toEqual(["b", "a"]);
    map = rememberOpen(map, "c", true, 2);
    expect(map).toEqual({ a: false, c: true });
  });
});

describe("the setting's first pick", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /// sidePanel.ts writes it at load, so each case loads it afresh.
  async function load(stored: Record<string, string>) {
    vi.stubGlobal("localStorage", {
      get length() {
        return Object.keys(stored).length;
      },
      key: (i: number) => Object.keys(stored)[i] ?? null,
      getItem: (k: string) => stored[k] ?? null,
      setItem: (k: string, v: string) => void (stored[k] = v),
      removeItem: (k: string) => void delete stored[k],
    });
    vi.resetModules();
    return import("@/lib/sidePanel");
  }

  it("is Shown on a fresh install", async () => {
    const stored: Record<string, string> = {};
    const { NEW_TASKS_KEY } = await load(stored);
    expect(JSON.parse(stored[NEW_TASKS_KEY]).map((p: NewTasksPick) => p.shown)).toEqual([true]);
  });

  it("is Hidden on an install from before, as new tasks opened then", async () => {
    const stored: Record<string, string> = { "ade.panelSide": '"right"' };
    const { NEW_TASKS_KEY } = await load(stored);
    expect(JSON.parse(stored[NEW_TASKS_KEY]).map((p: NewTasksPick) => p.shown)).toEqual([false]);
  });

  it("leaves a pick already made alone", async () => {
    const mine = JSON.stringify([{ at: T0, shown: true }, { at: T1, shown: false }]);
    const stored: Record<string, string> = { "ade.panelInNewTasks": mine };
    await load(stored);
    expect(stored["ade.panelInNewTasks"]).toBe(mine);
  });

  it("moves a width saved per session onto the app's one, and clears the rest", async () => {
    const stored: Record<string, string> = {
      "ade.rightPanelWidth.a": "400",
      "ade.rightPanelWidth.b": "300",
      "ade.rightPanelWidth": "600",
    };
    const { adoptLegacyWidth, WIDTH_KEY } = await load(stored);
    adoptLegacyWidth([{ sessionId: "a", modified: T0 }, { sessionId: "b", modified: T1 }]);
    expect(stored[WIDTH_KEY]).toBe("300");
    expect(Object.keys(stored).filter((k) => k.startsWith("ade.rightPanelWidth."))).toEqual([]);
    // The pages' own width is theirs.
    expect(stored["ade.rightPanelWidth"]).toBe("600");
  });

  it("waits for the index before clearing widths it cannot place yet", async () => {
    const stored: Record<string, string> = { "ade.rightPanelWidth.a": "400" };
    const { adoptLegacyWidth, WIDTH_KEY } = await load(stored);
    adoptLegacyWidth([], "b");
    expect(stored["ade.rightPanelWidth.a"]).toBe("400");
    adoptLegacyWidth([{ sessionId: "a", modified: T0 }], "b");
    expect(stored[WIDTH_KEY]).toBe("400");
    expect(stored["ade.rightPanelWidth.a"]).toBeUndefined();
  });

  it("keeps an app width already dragged to over one saved per session", async () => {
    const stored: Record<string, string> = { "ade.panelWidth": "280", "ade.rightPanelWidth.a": "400" };
    const { adoptLegacyWidth, WIDTH_KEY } = await load(stored);
    adoptLegacyWidth([{ sessionId: "a", modified: T0 }], "a");
    expect(stored[WIDTH_KEY]).toBe("280");
    expect(stored["ade.rightPanelWidth.a"]).toBeUndefined();
  });
});
