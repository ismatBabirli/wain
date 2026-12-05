import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import BotAvatar from "@/components/BotAvatar";
import ChatNotifyMark from "@/components/ChatNotifyMark";
import NoticeStack from "@/components/NoticeStack";
import SettingsPage from "@/components/SettingsPage";
import NotifySetLine from "@/components/chat/NotifySetLine";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import { useIntegrations } from "@/hooks/useIntegrations";
import { pushNotice } from "@/hooks/useNotices";
import { keepBots } from "@/lib/bots";
import { LOCAL } from "@/lib/transport";
import type { Bot, ChatSetting, NotifyState, SessionIndexItem } from "@/types/events";
import "../App.css";

/// Notifications (#224) with the server stubbed: Settings → Notifications as
/// the app draws it, the bell after a chat's name with its tooltip (hover
/// one), the line a bot's change leaves with its Undo, and the corner cards
/// the four kinds raise. Every write lands in the stubbed state and is logged
/// under the page, so a switch, a Reset or an Undo shows what the server was
/// asked and redraws from its answer.

const bot = (id: string, name: string, shape: string, hue: number): Bot =>
  ({ id, name, path: `/bots/${id}`, created: "2026-11-01T00:00:00Z", avatar: { shape, hue } }) as unknown as Bot;

const designer = bot("designer", "Designer", "round", 80);
const manager = bot("manager", "Chatale AI: Manager", "hexagon", 25);
const engineer = bot("engineer", "Wain ADE: Senior Engineer", "boxy", 220);
keepBots(LOCAL, [designer, manager, engineer]);

const item = (sessionId: string, title: string, cwd: string, parentSessionId: string | null = null) =>
  ({ sessionId, title, cwd, projectPath: cwd, parentSessionId, hidden: !!parentSessionId }) as unknown as SessionIndexItem;

const items = [
  item("engineer-chat", "Wain ADE: Senior Engineer", engineer.path),
  item("task-login", "Fix the login redirect loop", "/code/wain", "engineer-chat"),
];

const at = (h: number, m: number) => {
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d.toISOString();
};

const setting = (chat: string, mode: ChatSetting["mode"], until: string | null = null): ChatSetting => ({
  chat,
  mode,
  since: "2026-12-04T09:12:00Z",
  until,
  by: "Wain ADE: Senior Engineer",
});

let state: NotifyState = {
  toggles: { asks: true, messages: true, ready: true, failures: true, at: "2026-12-04T09:00:00Z" },
  chats: [
    setting("bot:designer", "muted"),
    setting("bot:manager", "muted", at(23, 40)),
    setting("task-login", "everything"),
  ],
};

const listeners = new Set<(line: string) => void>();
const log = (line: string) => listeners.forEach((l) => l(line));

mockIPC(
  async (cmd, args) => {
    const call =
      cmd === "server_invoke"
        ? (args as { cmd: string; args: Record<string, unknown> })
        : { cmd, args: (args ?? {}) as Record<string, unknown> };
    switch (call.cmd) {
      case "list_servers":
        return [];
      case "notify_state":
        return state;
      case "set_notify_toggles": {
        const toggles = call.args.toggles as NotifyState["toggles"];
        state = { ...state, toggles };
        log(`set_notify_toggles ${JSON.stringify({ ...toggles, at: undefined })}`);
        return state;
      }
      case "set_chat_notify": {
        const { chat, mode, until } = call.args as { chat: string; mode: ChatSetting["mode"] | null; until: string | null };
        const rest = state.chats.filter((c) => c.chat !== chat);
        state = { ...state, chats: mode ? [...rest, { ...setting(chat, mode, until) }] : rest };
        log(`set_chat_notify ${chat} → ${mode ?? "default"}${until ? ` until ${until}` : ""}`);
        return state;
      }
      case "plugin:event|listen":
        return 0;
      case "transcription_status":
        throw "unknown command";
      default:
        return null;
    }
  },
  { shouldMockEvents: true },
);

function Row({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="flex h-8 items-center gap-2 rounded-md px-2 text-ui hover:bg-[var(--fill-soft,var(--muted))]">
      {children}
      <span className="truncate">{name}</span>
    </div>
  );
}

function Demo() {
  const integrations = useIntegrations(false);
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    const add = (line: string) => setLines((l) => [...l, line]);
    listeners.add(add);
    return () => void listeners.delete(add);
  }, []);

  const raise = () => {
    pushNotice({ sessionId: "a", kind: "asking", label: "Needs permission" });
    pushNotice({ sessionId: "b", kind: "completed", label: "Wrote to you" });
    pushNotice({ sessionId: "c", kind: "completed", label: "Ready to merge" });
    pushNotice({ sessionId: "d", kind: "failed", label: "Crashed" });
  };
  // The texts `billingAlert` gives for Chatale AI at 80% and Plorigo a day before deletion.
  const raiseCloud = () => {
    pushNotice({ sessionId: "org-chatale", kind: "cloud", label: "Chatale AI", detail: "Chatale AI has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU." });
    pushNotice({ sessionId: "org-plorigo", kind: "cloud", label: "Plorigo", detail: "Tomorrow, 5 Jan, Plorigo's saved Cloud tasks and bots on Cloud will be deleted." });
  };

  return (
    <TooltipProvider>
      <div className="flex flex-col gap-10 p-6">
        <DemoThemeBar />
        <section className="flex flex-col gap-2">
          <h2 className="text-ui font-medium text-muted-foreground">Settings → Notifications</h2>
          <div data-testid="settings" className="relative h-[820px] w-[1200px] overflow-hidden rounded-xl border border-border">
            <SettingsPage
              open
              onClose={() => {}}
              initialTab="notifications"
              projects={[]}
              sessionItems={items}
              spaces={[]}
              onSetProjectSpace={() => {}}
              onRemoveProject={() => {}}
              onCreateSpace={() => {}}
              onRenameSpace={() => {}}
              onRemoveSpace={() => {}}
              onMoveSpace={() => {}}
              onMoveProject={() => {}}
              panelInNewTasks
              onPanelInNewTasksChange={() => {}}
              autoHidePanel={false}
              onAutoHidePanelChange={() => {}}
              panelSide="right"
              onPanelSideChange={() => {}}
              integrations={integrations}
              updateStatus={null}
              updateManual="idle"
              updateBlocked={false}
              onCheckUpdates={() => {}}
              onInstallUpdate={() => {}}
              updateChannel="stable"
              onUpdateChannelChange={() => {}}
              cwd="/code/wain"
            />
          </div>
        </section>

        <section data-testid="marks" className="flex w-[300px] flex-col gap-2">
          <h2 className="text-ui font-medium text-muted-foreground">Bell after a chat's name (hover it)</h2>
          {[designer, manager].map((b) => (
            <Row key={b.id} name={b.name}>
              <BotAvatar seed={b.id} avatar={b.avatar} still className="block size-5" />
              <span className="order-last">
                <ChatNotifyMark server={LOCAL} sessionId={undefined} botId={b.id} />
              </span>
            </Row>
          ))}
          <Row name="Fix the login redirect loop">
            <span className="size-5" />
            <span className="order-last">
              <ChatNotifyMark server={LOCAL} sessionId="task-login" />
            </span>
          </Row>
        </section>

        <section data-testid="lines" className="flex w-[560px] flex-col gap-3.5">
          <h2 className="text-ui font-medium text-muted-foreground">The line a bot's change leaves</h2>
          <NotifySetLine sessionId="engineer-chat" chat="bot:designer" name="Designer" mode="muted" />
          <NotifySetLine
            sessionId="engineer-chat"
            chat="bot:manager"
            name="Chatale AI: Manager"
            mode="muted"
            until={at(23, 40)}
          />
          <NotifySetLine sessionId="engineer-chat" chat="bot:designer" name="Designer" mode="everything" />
          <NotifySetLine sessionId="engineer-chat" chat="bot:old" name="Researcher" mode={null} />
        </section>

        <section className="flex flex-col items-start gap-2">
          <h2 className="text-ui font-medium text-muted-foreground">Corner cards</h2>
          <button type="button" data-testid="raise" className="rounded-md border border-border px-2 py-1 text-ui" onClick={raise}>
            Raise one of each kind
          </button>
          <button type="button" data-testid="raise-cloud" className="rounded-md border border-border px-2 py-1 text-ui" onClick={raiseCloud}>
            Raise Cloud alerts
          </button>
        </section>

        <pre data-testid="log" className="text-xs text-muted-foreground">{lines.join("\n") || "no writes yet"}</pre>
      </div>
      <NoticeStack onSelect={() => {}} onOpenPr={() => {}} onOpenDrafts={() => {}} onOpenCloud={() => {}} onDeleteWorktree={() => {}} />
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
