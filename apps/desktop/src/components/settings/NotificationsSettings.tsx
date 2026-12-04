import type { ComponentType, ReactNode } from "react";
import { useId } from "react";
import {
  ChatBubbleOvalLeftEllipsisIcon,
  ExclamationTriangleIcon,
  QuestionMarkCircleIcon,
} from "@heroicons/react/16/solid";
import { BellOff, BellRing } from "lucide-react";

import BotAvatar from "@/components/BotAvatar";
import { PullsIcon } from "@/components/icons/SidebarIcons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { botAt, botOf, useBots } from "@/lib/bots";
import { allChatSettings, setChat, setToggles, useNotifyVersion, useToggles } from "@/lib/notifySettings";
import { modeLabel } from "@/lib/notifyWords";
import type { AlertKind, Bot, ChatSetting, SessionIndexItem } from "@/types/events";

const KINDS: { kind: AlertKind; label: string; description: string; Icon: ComponentType<{ className?: string }> }[] = [
  {
    kind: "asks",
    label: "Questions and approvals",
    description: "Permission requests, questions, secrets and logins a task needs from you.",
    Icon: QuestionMarkCircleIcon,
  },
  {
    kind: "messages",
    label: "Messages to me",
    description: "A bot or session writes to you: a finished job, a result, a problem it can't fix.",
    Icon: ChatBubbleOvalLeftEllipsisIcon,
  },
  { kind: "ready", label: "Ready to merge", description: "A pull request is ready to land.", Icon: PullsIcon },
  {
    kind: "failures",
    label: "Failures",
    description: "A session crashed, lost its connection or got stuck, and no bot is handling it.",
    Icon: ExclamationTriangleIcon,
  },
];

/// Settings → Notifications (#224): the four switches every server applies,
/// and the chats a bot gave a setting of their own.
export default function NotificationsSettings({ items }: { items: readonly SessionIndexItem[] }) {
  const toggles = useToggles();
  useNotifyVersion();
  const bots = useBots();
  const chats = allChatSettings();
  // Said once, under whichever group comes last.
  const everywhere = "Changes apply to all your devices.";

  return (
    <>
      <Group
        title="Notify me about"
        notes={[
          "Off stops that kind's banners, sounds and pushes. Unread marks and Waiting on you stay.",
          "Messages between bots, tasks and routines never notify you. To change this for one chat, ask a bot.",
          ...(chats.length ? [] : [everywhere]),
        ]}
      >
        {KINDS.map(({ kind, label, description, Icon }) => (
          <KindRow key={kind} label={label} description={description} Icon={Icon}>
            {(id) => (
              <Switch
                id={id}
                checked={toggles[kind]}
                onCheckedChange={(on) => setToggles({ ...toggles, [kind]: on })}
              />
            )}
          </KindRow>
        ))}
      </Group>
      {chats.length > 0 && (
        <Group
          title="Chats with their own setting"
          notes={[
            "Set by a bot when you asked. Muted still lets questions and approvals through. Reset puts a chat back on the switches above.",
            everywhere,
          ]}
        >
          {chats.map(({ server, setting }) => (
            <ChatRow
              key={`${server}:${setting.chat}`}
              setting={setting}
              {...described(setting, bots, items)}
              onReset={() => void setChat(server, setting.chat, null).catch((e) => console.warn("[notify reset]", e))}
            />
          ))}
        </Group>
      )}
    </>
  );
}

/// The name, face and owner a chat's row shows, read live so a rename shows.
function described(setting: ChatSetting, bots: readonly Bot[], items: readonly SessionIndexItem[]) {
  if (setting.chat.startsWith("bot:")) {
    const bot = bots.find((b) => `bot:${b.id}` === setting.chat);
    return { name: bot?.name ?? "A bot", bot };
  }
  const item = items.find((i) => i.sessionId === setting.chat);
  const own = item ? botAt(bots, item.cwd) : undefined;
  if (own) return { name: own.name, bot: own };
  const owner = botOf(bots, items, setting.chat);
  return { name: item?.title || "A chat", owner: owner && `${owner.name}'s task` };
}

function Group({ title, notes, children }: { title: string; notes: string[]; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="pl-0.5 text-ui font-semibold text-foreground">{title}</h2>
      <div className="flex flex-col rounded-xl bg-background dark:bg-(--veil-card)">{children}</div>
      <div className="flex flex-col gap-1.5 pt-1 pl-0.5">
        {notes.map((n) => (
          <p key={n} className="text-xs leading-[17px] text-muted-foreground">
            {n}
          </p>
        ))}
      </div>
    </section>
  );
}

/// The hairline sits on the text column, not the glyph, so it starts where the
/// words do; the first row has none.
const rowBody =
  "flex min-w-0 flex-1 items-center gap-3 py-[13px] pr-3 [:not(:first-child)>&]:border-t [:not(:first-child)>&]:border-hairline";

function Tile({ children }: { children: ReactNode }) {
  return (
    <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-card text-foreground ring-1 ring-hairline">
      {children}
    </span>
  );
}

function KindRow({
  label,
  description,
  Icon,
  children,
}: {
  label: string;
  description: string;
  Icon: ComponentType<{ className?: string }>;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-3 pl-3.5">
      <Tile>
        <Icon className="size-4" />
      </Tile>
      <div className={rowBody}>
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <label htmlFor={id} className="text-ui font-medium">
            {label}
          </label>
          <p className="text-ui text-muted-foreground">{description}</p>
        </div>
        {children(id)}
      </div>
    </div>
  );
}

function ChatRow({
  setting,
  name,
  bot,
  owner,
  onReset,
}: {
  setting: ChatSetting;
  name: string;
  bot?: Bot;
  owner?: string;
  onReset: () => void;
}) {
  const Bell = setting.mode === "everything" ? BellRing : BellOff;
  return (
    <div className="flex items-center gap-3 pl-3.5">
      {bot ? (
        <BotAvatar seed={bot.id} avatar={bot.avatar} still className="block size-7 shrink-0" />
      ) : (
        <Tile>
          <PullsIcon className="size-4" />
        </Tile>
      )}
      <div className={rowBody}>
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className="truncate text-ui font-medium">{name}</span>
          <span className="flex min-w-0 items-center gap-[5px] text-ui text-muted-foreground">
            <Bell className="size-3 shrink-0" aria-hidden />
            <span className="truncate">
              {modeLabel(setting)}
              {owner && ` · ${owner}`}
            </span>
          </span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="bg-[var(--fill-soft,var(--muted))] text-ui font-medium"
          aria-label={`Reset ${name}`}
          onClick={onReset}
        >
          Reset
        </Button>
      </div>
    </div>
  );
}
