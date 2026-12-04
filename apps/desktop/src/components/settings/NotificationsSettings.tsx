import type { ComponentType, ReactNode } from "react";
import { BellOff, BellRing } from "lucide-react";

import BotAvatar from "@/components/BotAvatar";
import { FeedbackIcon, PullRequestIcon, QuestionIcon, WarningIcon } from "@/components/WainIcons";
import SettingRow from "@/components/settings/SettingRow";
import { CardRow, IconTile, Note, Notes, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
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
    Icon: QuestionIcon,
  },
  {
    kind: "messages",
    label: "Messages to me",
    description: "A bot or session writes to you: a finished job, a result, a problem it can't fix.",
    Icon: FeedbackIcon,
  },
  { kind: "ready", label: "Ready to merge", description: "A pull request is ready to land.", Icon: PullRequestIcon },
  {
    kind: "failures",
    label: "Failures",
    description: "A session crashed, lost its connection or got stuck, and no bot is handling it.",
    Icon: WarningIcon,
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
          <SettingRow key={kind} id={`notify-${kind}`} icon={<Icon />} label={label} description={description}>
            <Switch
              id={`notify-${kind}`}
              checked={toggles[kind]}
              onCheckedChange={(on) => setToggles({ ...toggles, [kind]: on })}
            />
          </SettingRow>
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
    <SettingsSection title={title}>
      <SettingsCard>{children}</SettingsCard>
      <Notes>
        {notes.map((n) => (
          <Note key={n}>{n}</Note>
        ))}
      </Notes>
    </SettingsSection>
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
    <CardRow
      icon={
        bot ? (
          <BotAvatar seed={bot.id} avatar={bot.avatar} still className="block size-7 shrink-0" />
        ) : (
          <IconTile>
            <PullRequestIcon />
          </IconTile>
        )
      }
      title={name}
      detail={
        <span className="flex min-w-0 items-center gap-[5px]">
          <Bell className="size-3 shrink-0" aria-hidden />
          <span className="truncate">
            {modeLabel(setting)}
            {owner && ` · ${owner}`}
          </span>
        </span>
      }
    >
      <Button variant="secondary" size="sm" aria-label={`Reset ${name}`} onClick={onReset}>
        Reset
      </Button>
    </CardRow>
  );
}
