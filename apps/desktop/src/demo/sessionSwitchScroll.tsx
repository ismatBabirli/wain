import React, { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom/client";
import { flushSync } from "react-dom";

import Chat from "@/components/Chat";
import { TabBody } from "@/components/RightPanel";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { cn } from "@/lib/utils";
import type { AgentEvent, SessionSnapshot } from "@/types/events";
import "../App.css";

/// The real `Chat`, kept across sessions the way App's single view keeps it,
/// inside the real `TabBody`. The question: a session the reader scrolled up
/// in must come back on the same row after a switch, while one left at its
/// bottom still follows it. **Run check** plays each trip for a session and a
/// bot chat and puts the verdict in the window title; **Watch it** plays the
/// first trip slowly, for a recording.

type Base = { id: string; title: string; count: number };
const BASES: Base[] = [
  { id: "alpha", title: "Alpha", count: 40 },
  { id: "beta", title: "Beta", count: 12 },
  { id: "gamma", title: "Gamma", count: 6 },
];

let seq = 0;
const event = (payload: AgentEvent["payload"]): AgentEvent => ({
  id: `e${seq}`,
  sessionId: "demo-session-switch",
  harness: "claude_code",
  seq: seq++,
  ts: new Date(Date.now() - 6_000_000 + seq * 1000).toISOString(),
  turnId: null,
  subagent: null,
  payload,
});

const LOREM =
  "This paragraph is long enough to wrap a few times, so every exchange adds real height to the transcript and the scroller has somewhere to go.";

/// One exchange: a prompt, a reply and a closed turn.
const exchange = (title: string, n: number): AgentEvent[] => [
  event({
    type: "user_message",
    text: `${title} message ${n}`,
    images: [],
    issues: [],
    baseline: null,
    queued: false,
    from: null,
    cwd: null,
  } as AgentEvent["payload"]),
  event({ type: "assistant_text", block: null, text: `${title} reply ${n}. ${LOREM}` }),
  event({ type: "turn_completed", status: "success", stopReason: "end_turn", finalText: null, usage: null, durationMs: 1000, head: null, authFailed: false } as AgentEvent["payload"]),
];

const seed = () =>
  Object.fromEntries(
    BASES.map((b) => [b.id, Array.from({ length: b.count }, (_, i) => exchange(b.title, i + 1)).flat()]),
  ) as Record<string, AgentEvent[]>;

const frames = (n: number) =>
  new Promise<void>((done) => {
    const step = (left: number) => (left ? requestAnimationFrame(() => step(left - 1)) : done());
    step(n);
  });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

const noop = () => {};

const scroller = () => document.querySelector<HTMLElement>("[data-chat-box] .overflow-y-auto");

/// The first row on screen below the scroller's top, by its text and how far
/// down it sits: what the reader would call "where I was".
function topSpot(): { label: string; offset: number } | null {
  const el = scroller();
  const content = el?.firstElementChild;
  if (!el?.clientHeight || !content) return null;
  const top = el.getBoundingClientRect().top;
  for (const node of content.children) {
    if (node.hasAttribute("data-bot-passing")) continue;
    const box = node.getBoundingClientRect();
    if (box.bottom <= top) continue;
    const text = (node.textContent ?? "").match(/(Alpha|Beta|Gamma) (message|reply) \d+/)?.[0] ?? "?";
    return { label: text, offset: Math.round(box.top - top) };
  }
  return null;
}

const gap = () => {
  const el = scroller();
  if (!el?.clientHeight) throw new Error("no chat on screen");
  return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight);
};

const describe = (s: { label: string; offset: number } | null) => (s ? `${s.label} at ${s.offset}px` : "nothing");

function Demo() {
  const [events, setEvents] = useState(seed);
  const [selected, setSelected] = useState("alpha");
  const [shown, setShown] = useState(true);
  const [bot, setBot] = useState(false);
  const [verdict, setVerdict] = useState("");
  const [readout, setReadout] = useState("");

  const base = BASES.find((b) => b.id === selected)!;
  // A bot chat is its own session, as in the app, so a spot taken in one
  // layout is never read back in the other.
  const session = useMemo(
    () =>
      ({
        events: events[selected],
        olderBefore: null,
        sessionId: `demo-${selected}${bot ? "-bot" : ""}`,
        harness: "claude_code",
        cwd: "/tmp",
        projectPath: "/tmp",
        branch: null,
        worktreeName: null,
        worktreeRemoved: false,
        title: base.title,
        titleLocked: false,
      }) as unknown as SessionSnapshot,
    [events, selected, bot, base.title],
  );

  // What the reader sees at the top, kept current for a screenshot.
  useEffect(() => {
    let frame = 0;
    const tick = () => {
      const el = scroller();
      const left = el?.clientHeight ? el.scrollHeight - el.scrollTop - el.clientHeight : null;
      setReadout(left === null ? "chat tab hidden" : `${base.title}: ${left < 40 ? "at the bottom" : describe(topSpot())}`);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [base.title]);

  const addReplies = (id: string, n: number) =>
    setEvents((all) => {
      const title = BASES.find((b) => b.id === id)!.title;
      const more = Array.from({ length: n }, (_, i) => exchange(title, all[id].length / 3 + i + 1)).flat();
      return { ...all, [id]: [...all[id], ...more] };
    });

  /// One step of a trip, slowed down when watched.
  const step = async (pause: number, change: () => void) => {
    flushSync(change);
    await frames(4);
    if (pause) await sleep(pause);
  };
  const scrollTo = (top: (el: HTMLElement) => number) => () => {
    const el = scroller();
    if (el) el.scrollTop = top(el);
  };
  const toBottom = scrollTo((el) => el.scrollHeight);
  const toMiddle = scrollTo((el) => el.scrollHeight / 2);
  const toTop = scrollTo(() => 0);
  const pick = (id: string) => () => setSelected(id);

  /// Scrolls Alpha up, visits another session, comes back. `away` is what
  /// happens meanwhile.
  const trip = async (pause: number, away: () => Promise<void> = async () => {}) => {
    await step(pause, pick("alpha"));
    await step(0, toBottom);
    await step(pause, toMiddle);
    const before = topSpot();
    await step(pause, pick("beta"));
    await step(pause, toBottom);
    await away();
    await step(pause, pick("alpha"));
    const after = topSpot();
    const same = !!before && !!after && before.label === after.label && Math.abs(before.offset - after.offset) <= 1;
    return same ? "kept" : `left on ${describe(before)}, came back to ${describe(after)}`;
  };

  const legs: [string, (pause: number) => Promise<string>][] = [
    ["scrolled up", (pause) => trip(pause)],
    [
      "read far back",
      async (pause) => {
        await step(pause, pick("alpha"));
        for (let i = 0; i < 4; i++) await step(0, toTop);
        return trip(pause);
      },
    ],
    ["replies landed", (pause) => trip(pause, () => step(pause, () => addReplies("alpha", 3)))],
    [
      "tab hidden",
      (pause) =>
        trip(pause, async () => {
          await step(pause, () => setShown(false));
          await step(pause, pick("alpha"));
          await step(pause, () => setShown(true));
        }),
    ],
    [
      "switch reveals chat",
      async (pause) => {
        await step(pause, pick("alpha"));
        await step(0, toBottom);
        await step(pause, toMiddle);
        const before = topSpot();
        await step(pause, pick("beta"));
        await step(pause, () => setShown(false));
        flushSync(() => {
          setSelected("alpha");
          setShown(true);
        });
        const el = scroller();
        if (!el) return "chat missing after reveal";
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
        await frames(4);
        const after = topSpot();
        return before && after && before.label === after.label && before.offset === after.offset
          ? "kept" : `left on ${describe(before)}, came back to ${describe(after)}`;
      },
    ],
    [
      "bottom follows",
      async (pause) => {
        await step(pause, pick("alpha"));
        await step(pause, toBottom);
        await step(pause, pick("gamma"));
        await step(pause, () => addReplies("alpha", 2));
        await step(pause, pick("alpha"));
        const left = gap();
        return left < 40 ? "kept" : `${left}px short of the bottom`;
      },
    ],
    [
      "each its own",
      async (pause) => {
        await step(pause, pick("beta"));
        await step(0, toBottom);
        await step(pause, scrollTo((el) => el.scrollHeight / 3));
        const beta = topSpot();
        const alpha = await trip(pause);
        // The trip left Beta at its bottom; take it up again and visit Alpha.
        await step(pause, pick("beta"));
        await step(pause, scrollTo((el) => el.scrollHeight / 3));
        const again = topSpot();
        await step(pause, pick("alpha"));
        await step(pause, pick("beta"));
        const back = topSpot();
        const kept = back?.label === again?.label && Math.abs((back?.offset ?? 0) - (again?.offset ?? 0)) <= 1;
        return alpha !== "kept" ? alpha : kept && beta ? "kept" : `Beta came back to ${describe(back)}`;
      },
    ],
  ];

  const runCheck = async () => {
    const results: string[] = [];
    for (const isBot of [false, true]) {
      flushSync(() => setBot(isBot));
      await frames(3);
      for (const [name, leg] of legs) {
        try {
          results.push(`${isBot ? "bot" : "session"} ${name}: ${await leg(0)}`);
        } catch (e) {
          results.push(`${isBot ? "bot" : "session"} ${name}: ${(e as Error).message}`);
        }
      }
    }
    const pass = results.every((r) => r.endsWith("kept"));
    const text = `${pass ? "PASS" : "FAIL"} — ${results.join(", ")}`;
    setVerdict(text);
    document.title = text;
  };

  const watch = async () => {
    const result = await trip(1200);
    setVerdict(result === "kept" ? "Alpha came back where it was left" : result);
  };

  // `?run` starts the check on load, for a script driving Safari.
  useEffect(() => {
    if (!new URLSearchParams(location.search).has("run")) return;
    // Cancelled on cleanup, or StrictMode's second mount starts a second check.
    const timer = setTimeout(() => void runCheck(), 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <TooltipProvider>
      <div className="flex h-screen flex-col gap-3 p-6 pb-20">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-medium">Scroll spot across a session switch</h1>
          <p className="text-ui text-muted-foreground">
            Scroll up in a session, open another, come back. It should sit where you left it.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setShown((s) => !s)}>
            {shown ? "Hide tab" : "Show tab"}
          </Button>
          <Button size="sm" variant="outline" onClick={() => addReplies(selected, 1)}>
            Add reply
          </Button>
          <Button size="sm" variant="outline" onClick={() => setBot((b) => !b)}>
            {bot ? "Bot chat" : "Session chat"}
          </Button>
          <Button size="sm" variant="outline" onClick={() => void watch()}>
            Watch it
          </Button>
          <Button size="sm" onClick={() => void runCheck()}>
            Run check
          </Button>
          <span className="text-ui text-muted-foreground" data-verdict>
            {verdict}
          </span>
        </div>
        <div className="flex min-h-0 flex-1 gap-3">
          <nav className="flex w-44 shrink-0 flex-col gap-1">
            {BASES.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => setSelected(b.id)}
                className={cn(
                  "rounded-md px-3 py-2 text-left text-ui",
                  b.id === selected ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50",
                )}
              >
                {b.title}
              </button>
            ))}
            <p className="mt-3 px-3 text-ui text-muted-foreground" data-readout>
              {readout}
            </p>
          </nav>
          <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-border" data-chat-box>
            <TabBody active={shown}>
              <div className="min-h-0 flex-1">
                <Chat
                  session={session}
                  bot={bot}
                  active={shown}
                  visible={shown}
                  onOpenSubagent={noop}
                  onOpenSession={noop}
                  onOpenSubagentPanel={noop}
                  onOpenPlan={noop}
                  onRespondPermission={noop}
                  onAnswerQuestions={noop}
                />
              </div>
            </TabBody>
            {!shown && <p className="m-auto text-ui text-muted-foreground">Another tab</p>}
          </div>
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
