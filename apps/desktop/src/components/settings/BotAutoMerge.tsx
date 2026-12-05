import { useState } from "react";

import BotAvatar from "@/components/BotAvatar";
import { CardRow, Note, Notes, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { Switch } from "@/components/ui/switch";
import { inOrder, setAutoMerge, useBots } from "@/lib/bots";
import type { Bot } from "@/types/events";

/// Each bot's Auto merge switch, the same one under its chat's merge cards.
/// Only bots whose agent takes the permission are listed.
export default function BotAutoMerge() {
  const bots = inOrder(useBots()).filter((b) => b.autoMerge !== undefined);
  if (bots.length === 0) return null;
  return (
    <SettingsSection title="Auto merge">
      <SettingsCard>
        {bots.map((bot) => (
          <BotRow key={bot.id} bot={bot} />
        ))}
      </SettingsCard>
      <Notes>
        <Note>Lets a bot merge work you approve with 👍.</Note>
      </Notes>
    </SettingsSection>
  );
}

function BotRow({ bot }: { bot: Bot }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <CardRow
      // Out of the row's height, which the one-line title sets: 42px, as the board draws it.
      icon={<BotAvatar seed={bot.id} avatar={bot.avatar} className="-my-1.5 block size-7 shrink-0 scale-[1.18]" still />}
      title={bot.name}
      detail={error && <span className="text-destructive" title={error}>Couldn't change Auto merge</span>}
    >
      <Switch
        aria-label={`Auto merge for ${bot.name}`}
        checked={bot.autoMerge === true}
        onCheckedChange={(on) => {
          setError(null);
          setAutoMerge(bot, on).catch((e) => setError(String(e)));
        }}
      />
    </CardRow>
  );
}
