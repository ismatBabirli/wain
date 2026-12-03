import { describe, expect, it, vi } from "vitest";

import type { RefusalHide } from "@/lib/serverBrowser";

type Handler = (e: { server: string; payload: unknown }) => void;
const handlers = new Map<string, Handler>();
const invoke = vi.fn(async (cmd: string, _args?: unknown): Promise<unknown> => (cmd === "server_browser_take" ? { driver: 9 } : null));
vi.mock("@/lib/transport", () => ({
  LOCAL: "local",
  invoke: (cmd: string, args?: unknown) => invoke(cmd, args),
  listen: (event: string, handler: Handler) => {
    handlers.set(event, handler);
    return Promise.resolve(() => undefined);
  },
  // "here" is a session on this app's own server; every other is on vps.
  serverOfSession: (id: string) => (id === "here" ? "local" : "vps"),
  onSessionNoted: () => () => undefined,
}));
const servers: { id: string; liveBrowser: boolean }[] = [];
vi.mock("@/lib/servers", () => ({ remoteServers: () => servers, subscribeServers: () => () => undefined }));

// Node's navigator is the host's, so pin the platform these tests mean: a Mac.
vi.stubGlobal("navigator", { platform: "MacIntel" });
const sb = await import("@/lib/serverBrowser");
const browser = await import("@/lib/browser");

/// A frame as `servers.rs` hands it to the window.
function frame(server: string, header: object, jpeg: number[]): ArrayBuffer {
  const id = new TextEncoder().encode(server);
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(2 + id.length + 5 + head.length + jpeg.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, id.length);
  out.set(id, 2);
  out[2 + id.length] = 0xfe;
  view.setUint32(3 + id.length, head.length);
  out.set(head, 7 + id.length);
  out.set(jpeg, 7 + id.length + head.length);
  return out.buffer;
}

describe("parseFrame", () => {
  it("reads the server, header and JPEG", () => {
    const header = { sessionId: "s", tab: 3, seq: 12, metadata: { deviceWidth: 1440, deviceHeight: 900 } };
    const parsed = sb.parseFrame(frame("vps", header, [0xff, 0xd8, 1]));
    expect(parsed?.server).toBe("vps");
    expect(parsed?.header).toEqual(header);
    expect([...parsed!.jpeg]).toEqual([0xff, 0xd8, 1]);
  });

  it("refuses what is not a frame", () => {
    const bad = new Uint8Array(frame("vps", { seq: 1 }, []));
    bad[5] = 0x00;
    expect(sb.parseFrame(bad.buffer)).toBeNull();
    expect(sb.parseFrame(new ArrayBuffer(1))).toBeNull();
    // A header length running past the end.
    const short = frame("vps", { seq: 1 }, []).slice(0, 12);
    expect(sb.parseFrame(short)).toBeNull();
  });
});

describe("toPage", () => {
  const rect = { left: 100, top: 50, width: 720, height: 450 };

  it("maps a point on a scaled-down frame onto the page's CSS pixels", () => {
    const meta = { deviceWidth: 1440, deviceHeight: 900 };
    expect(sb.toPage(100, 50, rect, meta)).toEqual({ x: 0, y: 0 });
    expect(sb.toPage(460, 275, rect, meta)).toEqual({ x: 720, y: 450 });
    expect(sb.toPage(820, 500, rect, meta)).toEqual({ x: 1440, y: 900 });
  });

  it("takes the page's zoom and top offset off", () => {
    const meta = { deviceWidth: 1440, deviceHeight: 900, pageScaleFactor: 2, offsetTop: 100 };
    expect(sb.toPage(460, 275, rect, meta)).toEqual({ x: 360, y: 175 });
  });
});

describe("keys", () => {
  const key = (key: string, mods: Partial<KeyboardEvent> = {}) =>
    ({ key, code: `Key${key.toUpperCase()}`, keyCode: 65, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...mods }) as KeyboardEvent;

  it("types a plain key's text and none for a chord", () => {
    expect(sb.keyInput(key("a"), "down")).toMatchObject({ text: "a", modifiers: 0 });
    expect(sb.keyInput(key("a", { metaKey: true }), "down")).toMatchObject({ text: undefined, modifiers: 4 });
    expect(sb.keyInput(key("a"), "up")).toMatchObject({ action: "up", text: undefined });
    expect(sb.keyInput(key("Enter"), "down")).toMatchObject({ text: undefined });
  });

  it("gives the page its editing chords and leaves the app its own", () => {
    expect(sb.pageChord(key("a"))).toBe(true);
    expect(sb.pageChord(key("a", { metaKey: true }))).toBe(true);
    expect(sb.pageChord(key("z", { metaKey: true, shiftKey: true }))).toBe(true);
    expect(sb.pageChord(key("ArrowLeft", { metaKey: true }))).toBe(true);
    expect(sb.pageChord(key("w", { metaKey: true }))).toBe(false);
    expect(sb.pageChord(key("t", { metaKey: true }))).toBe(false);
    expect(sb.pageChord(key("1", { metaKey: true }))).toBe(false);
  });

  it("names CDP's modifier bits", () => {
    expect(sb.modifiers({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
    expect(sb.buttonName(2)).toBe("right");
  });
});

describe("the store, through its events", () => {
  it("follows a popup while driving and returns to its opener", async () => {
    sb.startServerBrowsers();
    const tabsEvent = handlers.get("server_browser_tabs")!;
    const send = (list: object[], driver: object | null) =>
      tabsEvent({ server: "vps", payload: { sessionId: "s1", tabs: list, agentTab: null, driver } });
    const t = (id: number, opener: number | null = null) => ({ id, url: "https://x.test/", title: "", loading: false, discarded: false, opener });

    send([t(1)], null);
    browser.selectServerTab("s1", 1);
    await sb.take("s1", 1, { width: 800, height: 600, scale: 2 });
    expect(sb.drivingHere("s1")).toBe(true);
    send([t(1)], { id: 9, device: "Mac", connected: true });
    send([t(1), t(2, 1)], { id: 9, device: "Mac", connected: true });
    expect(browser.serverPick("s1")).toBe(2);
    send([t(1)], { id: 9, device: "Mac", connected: true });
    expect(browser.serverPick("s1")).toBe(1);
    // Another device taking it ends this window's drive.
    send([t(1)], { id: 10, device: "iPhone", connected: true });
    expect(sb.drivingHere("s1")).toBe(false);
  });

  it("takes a dropped drive back on reconnect", async () => {
    const live = handlers.get("live_state")!;
    const tabsEvent = handlers.get("server_browser_tabs")!;
    const t = { id: 5, url: "https://x.test/", title: "", loading: false, discarded: false, opener: null };
    tabsEvent({ server: "vps", payload: { sessionId: "s2", tabs: [t], agentTab: null, driver: null } });
    await sb.take("s2", 5, { width: 800, height: 600, scale: 2 });
    invoke.mockClear();
    live({ server: "vps", payload: { browsers: [{ sessionId: "s2", tabs: [t], agentTab: null, driver: { id: 9, device: "Mac", connected: false } }] } });
    expect(invoke).toHaveBeenCalledWith("server_browser_take", expect.objectContaining({ sessionId: "s2", tab: 5, device: "Mac" }));
  });
});

describe("takeForLogin", () => {
  const t = (id: number, url: string) => ({ id, url, title: "", loading: false, discarded: false, opener: null });
  const metrics = { width: 800, height: 600, scale: 2 };

  it("takes the agent's tab where it is on the site, else any tab on it", async () => {
    sb.startServerBrowsers();
    const tabsEvent = handlers.get("server_browser_tabs")!;
    tabsEvent({
      server: "vps",
      payload: { sessionId: "l1", tabs: [t(1, "https://linear.app/a"), t(2, "https://www.linear.app/login")], agentTab: 2, driver: null },
    });
    expect(await sb.takeForLogin("l1", "linear.app", "https://linear.app/login", metrics)).toBe(2);
    expect(browser.serverPick("l1")).toBe(2);

    tabsEvent({
      server: "vps",
      payload: { sessionId: "l2", tabs: [t(1, "https://example.com"), t(3, "https://linear.app/")], agentTab: 1, driver: null },
    });
    expect(await sb.takeForLogin("l2", "linear.app", "https://linear.app/login", metrics)).toBe(3);
  });

  it("opens the login page where no tab is on the site", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "server_browser_take" ? { driver: 9 } : cmd === "server_browser_open" ? { tab: 7 } : null,
    );
    expect(await sb.takeForLogin("l3", "linear.app", "https://linear.app/login", metrics)).toBe(7);
    expect(invoke).toHaveBeenCalledWith("server_browser_open", { sessionId: "l3", url: "https://linear.app/login" });
    expect(invoke).toHaveBeenCalledWith("server_browser_take", expect.objectContaining({ sessionId: "l3", tab: 7 }));
  });
});

describe("setupView", () => {
  it("shows a percentage while the server fetches, held under 100", () => {
    expect(sb.setupView({ state: "setting_up", percent: 42 })).toEqual({ kind: "setting_up", percent: 42 });
    expect(sb.setupView({ state: "setting_up", percent: 100 })).toEqual({ kind: "setting_up", percent: 99 });
    expect(sb.setupView({ state: "setting_up" })).toEqual({ kind: "setting_up", percent: 0 });
  });

  it("names each failure, with Retry everywhere but an unsupported machine", () => {
    expect(sb.setupView({ state: "failed", reason: "disk" })).toEqual({ kind: "failed", reason: "disk", host: null, detail: null, retry: true });
    expect(sb.setupView({ state: "failed", reason: "network", host: "downloads.wainhq.com" })).toMatchObject({
      reason: "network",
      host: "downloads.wainhq.com",
      retry: true,
    });
    expect(sb.setupView({ state: "failed", reason: "unsupported" })).toMatchObject({ reason: "unsupported", retry: false });
    expect(sb.setupView({ state: "failed", reason: "other", detail: "the archive did not contain ffmpeg" })).toMatchObject({
      reason: "other",
      detail: "the archive did not contain ffmpeg",
      retry: true,
    });
  });

  it("draws nothing once ready, while idle, or for a shape it cannot read", () => {
    expect(sb.setupView({ state: "ready" })).toBeNull();
    expect(sb.setupView({ state: "absent" })).toBeNull();
    expect(sb.setupView({ state: "fetching_faster" })).toBeNull();
    expect(sb.setupView(null)).toBeNull();
    expect(sb.setupView("ready")).toBeNull();
    // A reason a newer server adds still reads as a failure the reader can retry.
    expect(sb.setupView({ state: "failed", reason: "quota" })).toMatchObject({ reason: "other", retry: true });
  });

  it("asks the server for its prefetch again", async () => {
    invoke.mockClear();
    await sb.retrySetup("vps");
    expect(invoke).toHaveBeenCalledWith("server_browser_setup_retry", {});
  });
});

describe("where a session's browser lives (#210)", () => {
  it("is this app's own here, a server's with live view, an older server's without, and its app's while it hosts", () => {
    sb.startServerBrowsers();
    servers.splice(0, servers.length, { id: "vps", liveBrowser: false });
    expect(sb.browserHome("here")).toBe("here");
    expect(sb.browserHome("t1")).toBe("old");
    servers[0].liveBrowser = true;
    expect(sb.browserHome("t1")).toBe("server");
    handlers.get("app_browser")!({ server: "vps", payload: { on: true } });
    expect(sb.browserHome("t1")).toBe("app");
    // An app on this machine's own server is this app: its pages are here.
    handlers.get("app_browser")!({ server: "local", payload: { on: true } });
    expect(sb.browserHome("here")).toBe("here");
    handlers.get("live_state")!({ server: "vps", payload: { browsers: [] } });
    expect(sb.browserHome("t1")).toBe("server");
    handlers.get("live_state")!({ server: "vps", payload: { browsers: [], appBrowser: true } });
    expect(sb.browserHome("t1")).toBe("app");
    handlers.get("app_browser")!({ server: "vps", payload: { on: false } });
  });

  it("opens a link in the browser its agent drives", async () => {
    servers.splice(0, servers.length, { id: "vps", liveBrowser: true });
    invoke.mockClear();
    invoke.mockImplementation(async (cmd: string) => (cmd === "server_browser_open" ? { tab: 4 } : null));
    await sb.openInHome("t2", "http://localhost:5173/");
    expect(invoke).toHaveBeenCalledWith("server_browser_open", { sessionId: "t2", url: "http://localhost:5173/" });
    expect(browser.serverPick("t2")).toBe(4);

    handlers.get("app_browser")!({ server: "vps", payload: { on: true } });
    invoke.mockImplementation(async (cmd: string) => (cmd === "server_browser_open" ? { tab: null, app: true } : null));
    await sb.openInHome("t3", "https://example.com/");
    expect(invoke).toHaveBeenCalledWith("server_browser_open", { sessionId: "t3", url: "https://example.com/" });
    expect(browser.serverPick("t3")).toBe(null);
    handlers.get("app_browser")!({ server: "vps", payload: { on: false } });

    invoke.mockClear();
    await sb.openInHome("here", "https://example.com/");
    expect(invoke).toHaveBeenCalledWith("browser_open", { sessionId: "here", url: "https://example.com/", newTab: true });
  });

  it("sends a login card's Log in to the browser the asker drives", () => {
    expect(sb.loginOpens("here", true)).toBe("here");
    expect(sb.loginOpens("server", false)).toBe("take");
    // The app it asked from has quit since: its server's own browser took over.
    expect(sb.loginOpens("server", true)).toBe("take");
    expect(sb.loginOpens("app", false)).toBe("there");
    expect(sb.loginOpens("old", false)).toBe("take");
    // A machine this app holds no live word from, which said its app hosts.
    expect(sb.loginOpens("old", true)).toBe("there");
  });

  it("answers an app browser's login with its Done, then goes back to the card", async () => {
    const back = vi.fn();
    sb.startAppLogin("here", { machine: "macbook", requestId: "r1", back });
    invoke.mockClear();
    invoke.mockImplementation(async () => null);
    await sb.finishAppLogin("here");
    expect(invoke).toHaveBeenCalledWith("finish_browser_login", { sessionId: "here" });
    expect(back).toHaveBeenCalled();
  });

  it("takes the strip down when its card is answered any other way", () => {
    sb.startServerBrowsers();
    sb.startAppLogin("here", { machine: "macbook", requestId: "r2" });
    const answered = (requestId: string) =>
      handlers.get("agent_event")!({
        server: "local",
        payload: { sessionId: "bot", payload: { type: "browser_login_answered", requestId, site: "x", outcome: "declined" } },
      });
    answered("other");
    expect(sb.appLoginOf("here")).not.toBe(null);
    answered("r2");
    expect(sb.appLoginOf("here")).toBe(null);
  });
});

describe("googleRefusedLine", () => {
  it("points the reader at a Mac by the name they know it by", () => {
    expect(sb.googleRefusedLine("worker-ai", null, true)).toBe(
      "Google won't sign you in on worker-ai. Use a task on This Mac instead.",
    );
    expect(sb.googleRefusedLine("worker-ai", "Ismats-MacBook-Pro", false)).toBe(
      "Google won't sign you in on worker-ai. Use a task on Ismats‑MacBook‑Pro instead.",
    );
    expect(sb.googleRefusedLine("worker-ai", null, false)).toBe(
      "Google won't sign you in on worker-ai. Use a task on a Mac instead.",
    );
  });
});

describe("refusalHide", () => {
  /// The pane's × as it moves through a drive: each step the tab and drive the pane reads.
  const walk = (steps: ([boolean, boolean] | "×")[]) =>
    steps.reduce<RefusalHide>(
      (hide, step) => (step === "×" ? { ...hide, hidden: true } : sb.refusalHide(hide, ...step)),
      { hidden: false, refused: false, driving: false },
    );

  it("shows the line again at Done where Google still refuses", () => {
    const dismissed = walk([[false, true], [true, true], "×"]);
    expect(dismissed.hidden).toBe(true);
    expect(sb.refusalHide(dismissed, true, true).hidden).toBe(true);
    expect(sb.refusalHide(dismissed, true, false).hidden).toBe(false);
  });

  it("forgets × at a take, and once Google stops refusing", () => {
    expect(walk([[true, false], "×", [true, true]]).hidden).toBe(false);
    expect(walk([[false, true], [true, true], "×", [false, true], [true, true]]).hidden).toBe(false);
  });
});

// Last, since each fresh import below loads the store's modules again.
describe("DEVICE", () => {
  it("names this window by its machine's kind", async () => {
    for (const [platform, name] of [
      ["MacIntel", "Mac"],
      ["Win32", "Windows"],
      ["Linux x86_64", "Linux"],
    ]) {
      vi.stubGlobal("navigator", { platform });
      vi.resetModules();
      const { DEVICE } = await import("@/lib/serverBrowser");
      expect(DEVICE).toBe(name);
    }
  });
});
