import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useMemo } from "react";
import ReactDOM from "react-dom/client";

import EventRow from "@/components/chat/EventRow";
import { MergeCardChatContext, MergeCardHostContext, type MergeCardHost } from "@/components/chat/MergeCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { ChatSessionContext } from "@/hooks/useChatSession";
import { refreshBots } from "@/lib/bots";
import { readerMessagesAfter } from "@/lib/mergeCard";
import type { AgentEvent, Bot, PrMark } from "@/types/events";
import "../App.css";

/// Auto merge's strip under an open PR's merge card in a bot's chat (#295),
/// through the real `EventRow`, `MergeCard` and `AutoMergeHint`, with the
/// bots and `set_bot_auto_merge` answered in the page. Four bot chats: Scout
/// is off, Ops is off for its switch to be turned on ("just on"), Docs refuses
/// the switch (the error), and Release has Auto merge on already, so its card
/// draws no strip. The strip's hidden flag is cleared on every load.

localStorage.removeItem("wain.autoMergeHintHidden");

const bot = (id: string, name: string, autoMerge: boolean): Bot => ({
  id,
  name,
  path: `/bots/${id}`,
  created: "2026-11-01T10:00:00Z",
  autoMerge,
});

let bots: Bot[] = [bot("scout", "Scout", false), bot("ops", "Ops", false), bot("docs", "Docs", false), bot("release", "Release", true)];

mockIPC(async (cmd, args) => {
  const call =
    cmd === "server_invoke"
      ? (args as { cmd: string; args: Record<string, unknown> })
      : { cmd, args: args as Record<string, unknown> };
  switch (call.cmd) {
    case "list_servers":
      return [];
    case "list_bots":
      return bots;
    case "set_bot_auto_merge": {
      const { id, on } = call.args as { id: string; on: boolean };
      await new Promise((done) => setTimeout(done, 300));
      if (id === "docs") throw new Error("/bots/docs/.claude/settings.local.json is not valid JSON");
      bots = bots.map((b) => (b.id === id ? { ...b, autoMerge: on } : b));
      return null;
    }
    default:
      return null;
  }
});
void refreshBots();

let seq = 0;
const event = (session: string, payload: object): AgentEvent =>
  ({ id: `e${seq}`, sessionId: session, harness: "claude_code", seq: seq++, ts: "", turnId: null, subagent: null, payload }) as AgentEvent;

const pr: PrMark = {
  number: 231,
  url: "https://github.com/acme/site/pull/231",
  headRefName: "b231",
  isDraft: false,
  reviewDecision: null,
  state: "OPEN",
  checksState: "CLEAR",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
};

const host: MergeCardHost = {
  prNumbered: () => pr,
  missing: () => {},
  titleOf: () => undefined,
  tasksOf: () => [],
  mergeBlock: () => null,
  merge: () => new Promise((done) => setTimeout(done, 1000)),
  open: () => {},
  fixConflicts: () => new Promise((done) => setTimeout(done, 600)),
};

function Chat({ id, name }: { id: string; name: string }) {
  const events = useMemo(
    () => [
      event(id, { type: "user_message", text: "Fix the login redirect loop and open a PR when it's done.", images: [], issues: [], baseline: null, queued: false, from: null, cwd: null }),
      event(id, { type: "assistant_text", block: null, text: "Done. The guard sent /login back to itself once the session cookie expired. Tests pass and PR #231 is up." }),
      event(id, {
        type: "merge_card",
        taskId: `01a1d000-0000-7000-8000-00000000${id.length}${seq}`,
        title: "Fix the login redirect loop",
        projectPath: "/repo",
        branch: "b231",
        number: 231,
        url: pr.url,
      }),
    ],
    [id],
  );
  const chat = useMemo(() => ({ after: readerMessagesAfter(events), bot: true }), [events]);
  return (
    <div data-chat={id} className="flex flex-col gap-3 rounded-xl bg-(--surface-sheet) p-4">
      <span className="text-ui text-muted-foreground">{name}</span>
      <ChatSessionContext value={{ cwd: `/bots/${id}`, sessionId: id }}>
        <MergeCardChatContext value={chat}>
          <div className="flex flex-col gap-4" data-bot-chat>
            {events.map((e) => (
              <EventRow key={e.id} event={e} resultByCallId={new Map()} />
            ))}
          </div>
        </MergeCardChatContext>
      </ChatSessionContext>
    </div>
  );
}

function Demo() {
  return (
    <TooltipProvider>
      <MergeCardHostContext value={host}>
        <div className="mx-auto flex max-w-3xl flex-col gap-6 p-10">
          <h1 className="text-lg font-medium">Auto merge</h1>
          <Chat id="scout" name="Scout · off" />
          <Chat id="ops" name="Ops · turn the switch on for “just on”" />
          <Chat id="docs" name="Docs · its switch fails" />
          <Chat id="release" name="Release · Auto merge on, so no strip" />
        </div>
      </MergeCardHostContext>
      <DemoThemeBar />
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
