// The whole app with three bots and a few tasks, to look at the sidebar's bot
// rows beside the task rows. Ops works for 4s, then finishes with one more
// unread reply, then works again with the count still on its face, so the
// typing dots and the glimpse that replaces them both get seen. Wain Bot has
// no chat yet, as on a fresh install, so its row shows its welcome. Tauri's
// IPC is mocked as in the new-task demo. Drag a row to reorder it; **Run drag
// check** does that with synthetic pointer events, for an agent with no drag
// verb, and puts its verdict in the title.

import { emit } from "@tauri-apps/api/event";
import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import type { Bot, BotPreview, Project, SessionIndexItem, SessionStatus } from "@/types/events";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const PROJECTS: Project[] = [
  { path: "/Users/you/code/site", name: "site", space: null, lastSelected: "2026-11-06T00:00:00Z" },
];

const BOTS: Bot[] = [
  {
    id: "wain",
    name: "Wain Bot",
    path: "/Users/you/.wain/bots/wain",
    created: ago(9000),
    welcome: "Hi! I'm **Wain Bot**, your assistant for everything you build.",
  },
  { id: "ops", name: "Ops", path: "/Users/you/.wain/bots/ops", created: ago(9000), avatar: { shape: "blob", hue: 200 } },
  { id: "writer", name: "Writer", path: "/Users/you/.wain/bots/writer", created: ago(9000), avatar: { shape: "blob", hue: 30 } },
];

const item = (id: string, title: string, cwd: string, modified: string, status: SessionStatus = "idle"): SessionIndexItem => ({
  sessionId: `01a1d000-0000-7000-8000-00000000000${id}`,
  harness: "claude_code",
  cwd,
  projectPath: cwd,
  branch: null,
  worktreeName: null,
  worktreeRemoved: false,
  title,
  titleLocked: false,
  model: "opus",
  effort: null,
  permissionMode: "auto",
  fast: false,
  status,
  forkFrom: null,
  threadId: null,
  issues: [],
  parentSessionId: null,
  created: modified,
  modified,
  archived: false,
  pinned: false,
  hidden: false,
  aside: false,
  sleeping: false,
  continueOff: false,
});

const ITEMS: SessionIndexItem[] = [
  item("2", "Ops", BOTS[1].path, ago(2), "in_progress"),
  item("3", "Writer", BOTS[2].path, ago(26), "completed"),
  item("4", "Fix the pricing page copy", "/Users/you/code/site", ago(5)),
  item("5", "Audit the landing page", "/Users/you/code/site", ago(40), "in_progress"),
  item("6", "Add dark mode to docs", "/Users/you/code/site", ago(300)),
];
const [OPS, WRITER] = ITEMS;

const previews: Record<string, BotPreview> = {
  [OPS.sessionId]: { text: "Deploy is green. `site` is on 0.30.0 and the error rate is flat.", replies: 0 },
  [WRITER.sessionId]: { text: "## Draft ready\nThe changelog post for 0.30 is in `posts/0-30.md` — want a shorter intro?", replies: 2 },
};

const orderWrites: Record<string, number>[] = [];

function answer(cmd: string, args: Record<string, unknown>): unknown {
  switch (cmd) {
    case "list_projects":
      return PROJECTS;
    case "list_bots":
      return BOTS;
    case "set_bot_order": {
      // What the server does: write each place onto its bot, then say so.
      const places = args.places as Record<string, number>;
      orderWrites.push(places);
      for (const bot of BOTS) if (bot.id in places) bot.order = places[bot.id];
      setTimeout(() => void emit("bots_changed", null), 0);
      return null;
    }
    case "bot_previews":
      return Object.fromEntries((args.sessionIds as string[]).flatMap((id) => (previews[id] ? [[id, previews[id]]] : [])));
    case "list_session_index_items":
      return ITEMS;
    case "get_session_by_id": {
      // A chat opens on nothing: what is looked at here is the sidebar.
      const found = ITEMS.find((i) => i.sessionId === args.sessionId);
      return found ? { ...found, events: [], olderBefore: null, lite: false } : null;
    }
    case "get_session_since":
      return [];
    case "list_models":
    case "list_servers":
    case "list_drafts":
    case "list_slash_commands":
    case "check_agent_updates":
    case "agent_availability":
      return [];
    case "list_branches":
      return { current: "main", branches: ["main"], defaultBase: "main", dirty: 0 };
    case "set_app_selection":
    case "reconnect_servers":
    case "warm_file_index":
      return null;
    default:
      console.info("[demo] nothing stubbed for", cmd);
      throw `demo: nothing stubbed for ${cmd}`;
  }
}

mockConvertFileSrc("macos");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as { cmd?: string; args?: Record<string, unknown> };
    return cmd === "server_invoke" ? answer(a.cmd!, a.args ?? {}) : answer(cmd, a as Record<string, unknown>);
  },
  { shouldMockEvents: true },
);

const { default: App } = await import("@/App");
const { default: DemoThemeBar } = await import("@/demo/ThemeBar");
const { TooltipProvider } = await import("@/components/ui/tooltip");

const replies = ["Done: rotated the API keys and restarted the workers.", "Backups ran clean. Nothing needs you."];
let turn = 0;
const status = (sessionId: string, s: SessionStatus) =>
  emit("session_status", { sessionId, status: s, modified: s === "in_progress" ? null : new Date().toISOString() });
setInterval(() => {
  if (turn % 2 === 0) {
    previews[OPS.sessionId] = { text: replies[(turn / 2) % replies.length], replies: turn / 2 + 1 };
    void status(OPS.sessionId, "completed");
  } else void status(OPS.sessionId, "in_progress");
  turn++;
}, 4000);

/// A row's bot name: its first truncated line, since an unread count leads its text.
const nameOf = (row: Element) => row.querySelector(".truncate")?.textContent ?? "";

/// The bot rows in the sidebar, top to bottom.
function botRows(): HTMLElement[] {
  const first = [...document.querySelectorAll<HTMLElement>("aside button")].find((b) => nameOf(b) === BOTS[0].name);
  return first ? ([...first.parentElement!.children] as HTMLElement[]) : [];
}

const names = () => botRows().map(nameOf).join(", ");

/// A tap on the second row, which must open it, then a drag of the last row
/// to the top begun at once, with no hold, which must move it, write the
/// order once and open nothing when its release clicks.
async function dragCheck(): Promise<string> {
  const frame = () => new Promise((r) => requestAnimationFrame(r));
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const base = { pointerId: 1, pointerType: "mouse", isPrimary: true, bubbles: true, button: 0 };
  const press = (row: HTMLElement, type: string, y: number, buttons: number) => {
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new PointerEvent(type, { ...base, buttons, clientX: r.left + 40, clientY: y }));
  };
  // A synthetic pointerup fires no click, so each release clicks by hand, as a real one does.
  const release = (row: HTMLElement, y: number) => {
    press(row, "pointerup", y, 0);
    row.click();
  };
  const open = (row: HTMLElement) => row.className.includes("text-sidebar-accent-foreground");
  const out: string[] = [];
  const before = names();
  const writes = orderWrites.length;

  let rows = botRows();
  let row = rows[1];
  let y0 = row.getBoundingClientRect().top + 20;
  press(row, "pointerdown", y0, 1);
  press(row, "pointermove", y0 + 2, 1);
  release(row, y0 + 2);
  await wait(300);
  const tapped = open(botRows()[1]) && names() === before && orderWrites.length === writes;
  out.push(tapped ? "tap: opened, nothing moved" : "tap: did not open");

  rows = botRows();
  row = rows.at(-1)!;
  const moving = names().split(", ").at(-1)!;
  y0 = row.getBoundingClientRect().top + 20;
  const y1 = rows[0].getBoundingClientRect().top + 4;
  press(row, "pointerdown", y0, 1);
  press(row, "pointermove", y0 - 6, 1);
  await frame();
  const lifted = row.className.includes("z-10");
  out.push(lifted ? "drag: lifted at once" : "drag: not lifted");
  for (let i = 1; i <= 40; i++) {
    press(row, "pointermove", y0 + ((y1 - y0) * i) / 40, 1);
    await frame();
  }
  await wait(300);
  release(row, y1);
  await wait(500);
  const after = names();
  const dropped = !open(row);
  const top = BOTS.find((b) => b.order === 0)?.name;
  out.push(`drag: ${before} -> ${after}; ${orderWrites.length - writes} write, ${top} at 0`);
  out.push(dropped ? "drop: opened none" : "drop: opened the bot");
  const pass =
    tapped && lifted && dropped && after.startsWith(moving) && top === moving && orderWrites.length === writes + 1;
  document.title = `drag check: ${pass ? "pass" : "FAIL"} | ${out.join(" | ")}`;
  return out.join("\n");
}

function DragCheck() {
  const [result, setResult] = React.useState("");
  return (
    <div className="fixed right-4 bottom-4 z-50 flex max-w-sm flex-col items-end gap-2 rounded-xl border border-border bg-popover p-3 text-ui shadow-card">
      <button
        type="button"
        className="rounded-md bg-primary px-3 py-1 text-primary-foreground"
        onClick={() => void dragCheck().then(setResult)}
      >
        Run drag check
      </button>
      {result && <pre className="text-xs whitespace-pre-wrap">{result}</pre>}
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
    <TooltipProvider>
      <DemoThemeBar />
      <DragCheck />
    </TooltipProvider>
  </React.StrictMode>,
);
