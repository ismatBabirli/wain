import React, { useEffect, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import { flushSync } from "react-dom";

import Chat from "@/components/Chat";
import AttachmentTray from "@/components/composer/AttachmentTray";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { provisionalId } from "@/lib/provisional";
import { appendLive } from "@/lib/resync";
import { LOCAL } from "@/lib/transport";
import type { AgentEvent, Attachment, ImageRef, SessionSnapshot } from "@/types/events";
import "../App.css";

/// The real `Chat` and composer tray, for the pictures in a sent message: a
/// hairline round each, squares in a bot chat as in a session, and no blank
/// frames as the real message takes over from the one drawn at send. A tray
/// picture opens the viewer, and closing it gives the keys back to the text.
///
/// **Old handoff** lands the real message the way it landed before — a row of
/// its own, drawn from the archived file — so the two can be compared. **Run
/// check** puts the verdict in the window title.

const SESSION = "demo-sent-images";

const svg = (w: number, h: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`;

/// A white screenshot, the case the hairline is for; a wide dark one; a tall one.
const PICTURES = {
  white: svg(
    1200,
    800,
    `<rect width="1200" height="800" fill="#fff"/><rect x="60" y="60" width="500" height="36" rx="8" fill="#e5e5e5"/>` +
      `<rect x="60" y="140" width="1080" height="20" rx="6" fill="#f0f0f0"/><rect x="60" y="190" width="900" height="20" rx="6" fill="#f0f0f0"/>`,
  ),
  wide: svg(
    1600,
    500,
    `<defs><linearGradient id="g"><stop offset="0" stop-color="#111"/><stop offset="1" stop-color="#3a3f58"/></linearGradient></defs>` +
      `<rect width="1600" height="500" fill="url(#g)"/><circle cx="1300" cy="250" r="120" fill="#f5c542"/>`,
  ),
  tall: svg(500, 1000, `<rect width="500" height="1000" fill="#2563eb"/><rect x="60" y="80" width="380" height="380" rx="40" fill="#93c5fd"/>`),
};
type Picture = keyof typeof PICTURES;
const NAMES = Object.keys(PICTURES) as Picture[];

const dataUrl = (s: string) => `data:image/svg+xml;base64,${btoa(s)}`;
/// What the composer holds, and so what the row drawn at send paints from.
const preview = (p: Picture) => dataUrl(PICTURES[p]);
/// The archived copy, a different URL for the same picture: the document has
/// never decoded it, as it never has a file the server has just written.
const archived = (p: Picture) => dataUrl(PICTURES[p].replace("</svg>", "<!-- archived --></svg>"));

const archivedPath = (send: number, p: Picture) => `/home/demo/.wain/attachments/${SESSION}/${send}-${p}.svg`;

// `fileSrc` hands an archived path to Tauri's `convertFileSrc`, which asks this.
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
  convertFileSrc: (path: string) => archived((path.match(/-(\w+)\.svg$/)?.[1] ?? "white") as Picture),
  invoke: async (cmd: string) => {
    throw new Error(`demo: nothing stubbed for ${cmd}`);
  },
};

let seq = 0;
const event = (payload: AgentEvent["payload"], id = `e${seq}`): AgentEvent => ({
  id,
  sessionId: SESSION,
  harness: "claude_code",
  seq: seq++,
  ts: new Date(Date.now() - 600_000 + seq * 1000).toISOString(),
  turnId: null,
  subagent: null,
  payload,
});

const prompt = (text: string, images: ImageRef[], id?: string) =>
  event(
    { type: "user_message", text, images, issues: [], baseline: null, queued: false, from: null, cwd: null } as AgentEvent["payload"],
    id,
  );

const reply = (text: string) => [
  event({ type: "assistant_text", block: null, text }),
  event({ type: "turn_completed", status: "success", stopReason: "end_turn", finalText: null, usage: null, durationMs: 1000, head: null, authFailed: false } as AgentEvent["payload"]),
];

const archivedImages = (send: number): ImageRef[] =>
  NAMES.map((p) => ({ path: archivedPath(send, p), url: null, mimeType: "image/svg+xml" }));
const previewImages = (): ImageRef[] => NAMES.map((p) => ({ path: null, url: preview(p), mimeType: "image/svg+xml" }));

const snapshot = (events: AgentEvent[]): SessionSnapshot =>
  ({
    events,
    olderBefore: null,
    sessionId: SESSION,
    harness: "claude_code",
    cwd: "/tmp",
    projectPath: "/tmp",
    branch: null,
    worktreeName: null,
    worktreeRemoved: false,
    title: "Demo",
    titleLocked: false,
  }) as unknown as SessionSnapshot;

const TRAY: Attachment[] = [
  ...NAMES.slice(0, 2).map((p) => ({
    path: `/tmp/${p}.svg`,
    name: `${p}.svg`,
    mimeType: "image/svg+xml",
    size: 1000,
    isImage: true,
    preview: preview(p),
  })),
  { path: "/tmp/notes.md", name: "notes.md", mimeType: "text/markdown", size: 1000, isImage: false, preview: null },
];

const frames = (n: number) =>
  new Promise<void>((done) => {
    const step = (left: number) => (left ? requestAnimationFrame(() => step(left - 1)) : done());
    step(n);
  });
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const noop = () => {};

/// The pictures of the newest sent message.
const newestRow = () => [...document.querySelectorAll<HTMLImageElement>("[data-chat-box] img.sent-image")].slice(-NAMES.length);
const drawn = (img: HTMLImageElement) => img.complete && img.naturalWidth > 0;

function Demo() {
  const [events, setEvents] = useState(() => [
    prompt("Here are the three screens.", archivedImages(0)),
    ...reply("Thanks — the white one is the settings page, the wide one the header."),
  ]);
  const [bot, setBot] = useState(false);
  const [oldHandoff, setOldHandoff] = useState(false);
  const [verdict, setVerdict] = useState("");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const sends = useRef(0);

  /// What a send draws at once: a provisional row painting from the
  /// composer's bytes.
  const sendNow = () => {
    const n = ++sends.current;
    const row = prompt(`Sent ${n}, with pictures`, previewImages(), provisionalId());
    flushSync(() => setEvents((all) => [...all, row]));
    return { n, row };
  };
  /// The real message coming back, through the listener's own `appendLive` —
  /// or, under Old handoff, as it used to land: its own row, archived files.
  const land = (n: number, row: AgentEvent) => {
    const real = prompt(`Sent ${n}, with pictures`, archivedImages(n), `real-${n}`);
    real.seq = row.seq;
    flushSync(() =>
      setEvents((all) => (oldHandoff ? [...all.filter((e) => e !== row), real] : appendLive(all, real))),
    );
  };

  const send = async () => {
    const { n, row } = sendNow();
    await wait(600);
    land(n, row);
    await wait(300);
    flushSync(() => setEvents((all) => [...all, ...reply(`Got pictures ${n}.`)]));
  };

  /// Frames from the real message landing to every picture in its row drawn,
  /// and whether the row's elements survived the handoff.
  const measure = async () => {
    const { n, row } = sendNow();
    for (let i = 0; i < 30 && !newestRow().every(drawn); i++) await frames(1);
    const before = newestRow();
    land(n, row);
    let blank = 0;
    for (; blank < 60 && !newestRow().every(drawn); blank++) await frames(1);
    const kept = newestRow().every((img, i) => img === before[i]);
    return { blank, kept };
  };

  /// Opens a tray picture, closes the viewer, and asks where the keys went.
  const trayFocus = async () => {
    textRef.current?.focus();
    document.querySelector<HTMLButtonElement>("[data-tray] button[aria-label^='Open']")?.click();
    await wait(300);
    if (!document.querySelector("[role=dialog]")) return "viewer did not open";
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait(600);
    return document.activeElement === textRef.current ? "focus back on the text" : `focus on ${document.activeElement?.tagName}`;
  };

  const runCheck = async () => {
    const results: string[] = [];
    for (const isBot of [false, true]) {
      flushSync(() => setBot(isBot));
      await frames(5);
      const { blank, kept } = await measure();
      const imgs = newestRow();
      const square = imgs.every((img) => Math.abs(img.clientWidth - img.clientHeight) < 2);
      const edged = imgs.every((img) => parseFloat(getComputedStyle(img).borderTopWidth) > 0);
      results.push(
        `${isBot ? "bot" : "session"}: ${blank} blank frames, ${kept ? "same elements" : "remounted"}, ${square ? "square" : "not square"}, ${edged ? "border" : "no border"}`,
      );
    }
    results.push(`tray: ${await trayFocus()}`);
    const pass = results.every((r) => /: 0 blank frames, same elements, square, border$|focus back on the text$/.test(r));
    const text = `${pass ? "PASS" : "FAIL"} — ${results.join("; ")}`;
    setVerdict(text);
    document.title = text;
  };

  // `?run` starts the check on load, for a script driving a browser.
  useEffect(() => {
    if (!new URLSearchParams(location.search).has("run")) return;
    // Cancelled on cleanup, or StrictMode's second mount starts a second check.
    const timer = setTimeout(() => void runCheck(), 800);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <TooltipProvider>
      <div className="flex h-screen flex-col gap-3 p-6 pb-20">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-medium">Pictures in a sent message</h1>
          <p className="text-ui text-muted-foreground">
            Send, and the pictures should stay drawn as the real message lands. Each has a hairline; a bot chat
            draws the same squares as a session.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => void send()}>
            Send with pictures
          </Button>
          <Button size="sm" variant="outline" onClick={() => setBot((b) => !b)}>
            {bot ? "Bot chat" : "Session chat"}
          </Button>
          <Button size="sm" variant={oldHandoff ? "default" : "outline"} onClick={() => setOldHandoff((o) => !o)}>
            Old handoff
          </Button>
          <Button size="sm" onClick={() => void runCheck()}>
            Run check
          </Button>
          <span className="text-ui text-muted-foreground">{verdict}</span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-border" data-chat-box>
          <div className="min-h-0 flex-1">
            <Chat
              session={snapshot(events)}
              bot={bot}
              active
              onOpenSubagent={noop}
              onOpenSession={noop}
              onOpenSubagentPanel={noop}
              onOpenPlan={noop}
              onRespondPermission={noop}
              onAnswerQuestions={noop}
            />
          </div>
        </div>
        <div className="flex flex-col gap-2 rounded-xl border border-border p-3" data-tray>
          <AttachmentTray
            attachments={TRAY}
            server={LOCAL}
            onRemove={noop}
            modelTakesImages
            onViewerClosed={() => textRef.current?.focus()}
          />
          <textarea
            ref={textRef}
            rows={2}
            placeholder="Click a picture above, close the viewer, and keep typing."
            className="resize-none bg-transparent text-chat outline-none"
          />
        </div>
      </div>
      <DemoThemeBar />
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
