import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { Bot, ServerInfo } from "@/types/events";

// Tauri's event bus, held so a test can say what Rust would: the server list.
const tauri = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: async () => [] }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
    tauri.set(event, cb);
    return () => {};
  },
}));

const { BOT_TEMPLATES, templateServer, templatesBlocked } = await import("./botTemplates");
const { subscribeServers } = await import("./servers");

const bot = (id: string, created: string, over: Partial<Bot> = {}): Bot =>
  ({ id, name: id, path: `/h/.wain/bots/${id}`, created, ...over }) as Bot;
const remote = (id: string, created: string): Bot => bot(id, created, { path: `wain://${id}/root/.wain/bots/${id}` });

async function announce(list: Partial<ServerInfo>[]) {
  subscribeServers(() => {});
  // `start` reaches the bus a few awaits in.
  for (let i = 0; i < 10 && !tauri.has("servers_changed"); i++) await Promise.resolve();
  tauri.get("servers_changed")!({ payload: list.map((s) => ({ name: s.id, on: true, status: "connected", ...s })) });
}

describe("where Add makes a template bot", () => {
  it("is the server the last bot was made on", () => {
    const bots = [bot("ops", "2026-12-01T10:00:00+00:00"), remote("box", "2026-12-02T10:00:00+00:00")];
    expect(templateServer(bots)).toBe("box");
    expect(templateServer([...bots, bot("pm", "2026-12-03T09:00:00+00:00")])).toBe("local");
  });

  it("leaves Wain Bot out, and is This Mac with no bot of the reader's", () => {
    expect(templateServer([])).toBe("local");
    // Every Mac makes its own Wain Bot unasked, so a newer one says nothing.
    const wainBot = remote("box", "2026-12-03T10:00:00+00:00");
    expect(templateServer([bot("ops", "2026-12-01T10:00:00+00:00"), { ...wainBot, welcome: "hi" }])).toBe("local");
  });

  it("is refused, with the reason, on a server that is older or offline", async () => {
    expect(templatesBlocked("local")).toBeNull();
    await announce([
      { id: "new", botTemplates: true },
      { id: "old", botTemplates: false },
      { id: "down", botTemplates: true, status: "disconnected", error: "connection refused" },
    ]);
    expect(templatesBlocked("new")).toBeNull();
    expect(templatesBlocked("old")).toBe("Update old to start bots from templates");
    expect(templatesBlocked("down")).toBe("down is offline · connection refused");
  });
});

/// The gallery draws its cards from its own table, and `create_template_bot`
/// makes the bot from Rust's: the face and skills shown must be the ones made.
describe("the gallery's templates", () => {
  const root = join(__dirname, "../../src-tauri/src/bots");
  const rust = readFileSync(join(root, "templates.rs"), "utf8");

  it("are Rust's, in its order, with the same faces", () => {
    const made = [...rust.matchAll(/id: "([^"]+)",\s*name: "([^"]+)",\s*shape: "([^"]+)",\s*hue: ([\d.]+),/g)].map(
      ([, id, name, shape, hue]) => ({ id, name, avatar: { shape, hue: Number(hue) } }),
    );
    expect(BOT_TEMPLATES.map(({ id, name, avatar }) => ({ id, name, avatar }))).toEqual(made);
  });

  it("list each starter skill by its own heading", () => {
    for (const t of BOT_TEMPLATES) {
      const folders = [...rust.matchAll(new RegExp(`skill!\\("${t.id}", "([^"]+)"\\)`, "g"))].map((m) => m[1]);
      const headings = folders.map(
        (f) => /^# (.+)$/m.exec(readFileSync(join(root, "templates", t.id, "skills", f, "SKILL.md"), "utf8"))![1],
      );
      expect(t.skills).toEqual(headings);
    }
  });
});
