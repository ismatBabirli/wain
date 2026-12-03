import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import ReactDOM from "react-dom/client";

import Crew from "@/components/Crew";
import type { PaneChat } from "@/components/SplitView";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import type { PaneState } from "@/hooks/useSessions";
import type { CrewRow } from "@/lib/crew";
import type { AgentEvent, SessionIndexItem } from "@/types/events";
import "../App.css";

/// The crew above a chat's composer, holding one task that asked for two
/// secrets in a row (#211). Each card must start fresh: the second once came up
/// already reading Sharing…, every control disabled, until a chat switch
/// remounted it. The real `Crew`; the server is faked in the page, answering
/// as `answer_secret_request` does by logging `secret_answered`.

const TASK = "01a23d23-demo-task-asks-two";
const ASKS = [
  { requestId: "email", name: "TASK_EMAIL", label: "Task email", value: "scratch@example.test" },
  { requestId: "password", name: "TASK_PASSWORD", label: "Task password", value: "not-a-real-password" },
];

let seq = 0;
const event = (payload: unknown): AgentEvent =>
  ({ id: `e${seq}`, sessionId: TASK, harness: "claude_code", seq: seq++, ts: new Date().toISOString(), turnId: null, subagent: null, payload }) as AgentEvent;

const asked = () =>
  ASKS.map(({ requestId, name, label }) => event({ type: "secret_requested", requestId, name, label, reason: "Sign in to the scratch site" }));

let events: AgentEvent[] = asked();
const listeners = new Set<() => void>();
const setEvents = (next: AgentEvent[]) => {
  events = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

mockIPC(async (cmd, args) => {
  const call = cmd === "server_invoke" ? (args as { cmd: string; args: { requestId: string } }) : { cmd, args: args as { requestId: string } };
  if (call.cmd !== "answer_secret_request") return null;
  const { requestId } = call.args;
  // The round trip, then the close the server logs before it replies.
  await new Promise((r) => setTimeout(r, 400));
  const name = ASKS.find((a) => a.requestId === requestId)?.name;
  setEvents([...events, event({ type: "secret_answered", requestId, name, outcome: "saved", kept: false, always: false, auto: false })]);
  return null;
});

const ROW = {
  item: { sessionId: TASK, title: "Task asks two", created: "2026-12-03T18:00:00Z" } as SessionIndexItem,
  busy: false,
  asking: true,
  unread: false,
  background: false,
  serving: [],
} satisfies CrewRow;

const chat = { onRespondPermission: () => {}, onAnswerQuestions: () => {} } as unknown as PaneChat;

/// Polls until `get` answers, or gives up after 3s.
async function waitFor<T>(get: () => T | null | undefined | false): Promise<T | null> {
  for (let i = 0; i < 60; i++) {
    const got = get();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/// Answers each card in turn the way a reader does, and says whether every one
/// came up ready and closed on its own.
async function check(root: HTMLElement): Promise<string> {
  const field = (label: string) => root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  for (const { label, value } of ASKS) {
    const input = await waitFor(() => field(label));
    if (!input) return `FAIL: no ${label} card`;
    const share = input.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (input.disabled || share?.textContent !== "Share") return `FAIL: ${label} came up reading “${share?.textContent}”, its field ${input.disabled ? "disabled" : "enabled"}`;
    // React's onChange listens for `input`, and ignores a value set without the native setter.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const ready = await waitFor(() => !share.disabled);
    if (!ready) return `FAIL: ${label}'s Share never enabled`;
    share.click();
    if (!(await waitFor(() => !field(label)))) return `FAIL: ${label} never closed`;
  }
  return root.querySelector("form[data-secret-card]") ? "FAIL: a card is left after both were answered" : "PASS";
}

function Demo() {
  const shown = useSyncExternalStore(subscribe, () => events);
  const [verdict, setVerdict] = useState("");
  const [round, setRound] = useState(0);
  const crewRef = useRef<HTMLDivElement>(null);
  const paneState = () => ({ session: { events: shown } }) as unknown as PaneState;
  const reset = () => {
    setEvents(asked());
    setRound((n) => n + 1);
  };
  const run = async () => {
    // Drawn before the check reads it, or it fills the cards being replaced.
    flushSync(() => {
      reset();
      setVerdict("Running…");
    });
    const result = await check(crewRef.current!).catch((e) => `FAIL: ${e}`);
    setVerdict(result);
    document.title = `Crew cards: ${result}`;
  };
  return (
    <TooltipProvider>
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-6 py-10 pb-40">
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-medium">Crew cards</h1>
          <p className="text-ui text-muted-foreground">
            One task asked for two secrets. Answer the first: the second must come up ready, not on Sharing…. Run check answers both and
            puts the verdict in the title.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void run()}>
            Run check
          </Button>
          <Button size="sm" variant="secondary" onClick={reset}>
            Ask again
          </Button>
          <span data-verdict className="text-ui text-muted-foreground">
            {verdict}
          </span>
        </div>
        <div ref={crewRef} key={round}>
          <Crew stacked rows={[ROW]} paneState={paneState} onOpen={() => {}} chat={chat} />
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
