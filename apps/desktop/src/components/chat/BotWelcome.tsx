import AssistantMessage from "@/components/chat/AssistantMessage";
import { BotBubble } from "@/components/chat/BotTranscript";
import BotAvatar from "@/components/BotAvatar";
import type { BotTemplate } from "@/lib/botTemplates";
import { greetingOf } from "@/lib/bots";
import type { Bot } from "@/types/events";

/// A bot's chat before it has a session: its greeting, drawn as its first
/// replies in the column a transcript takes. The first send starts the session
/// and writes the same messages into its log, so nothing moves when the real
/// chat replaces this one.
export default function BotWelcome({ messages }: { messages: string[] }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-6 pt-6 pb-6">
        {messages.map((text, i) => (
          <BotBubble key={i}>
            <AssistantMessage text={text} />
          </BotBubble>
        ))}
      </div>
    </div>
  );
}

/// A template bot's first chat (#192), as the First chat after Add board draws
/// it: its face and name, its first message, and the starter skills it came
/// with. Like `BotWelcome`, no session is behind it until the first send.
export function TemplateWelcome({ bot, template }: { bot: Bot; template: BotTemplate }) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-3.5 px-6 pt-6 pb-6">
        <div className="flex items-center gap-2">
          <BotAvatar seed={bot.id} avatar={bot.avatar} className="size-7.5" />
          <span className="text-ui font-semibold text-foreground">{bot.name}</span>
        </div>
        {greetingOf(bot).map((text, i) => (
          <div key={i} className="bot-bubble max-w-[530px] self-start rounded-xl bg-(--veil-card) px-4 py-3.5">
            <AssistantMessage text={text} />
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Starter skills</span>
          {template.skills.map((skill) => (
            <span key={skill} className="rounded-sm bg-(--veil-raised) px-1.5 py-[3px]">
              {skill}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
