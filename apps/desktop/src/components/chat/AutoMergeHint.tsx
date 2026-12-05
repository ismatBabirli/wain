import { useEffect, useState } from "react";

import { CARD_SWITCH } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { autoMergeHintHidden, hideAutoMergeHint } from "@/lib/autoMergeHint";
import { setAutoMerge } from "@/lib/bots";
import { cn } from "@/lib/utils";
import type { Bot } from "@/types/events";

/// Under an open PR's merge card in a bot's chat, outside it: the bot's Auto
/// merge switch and what it is for, until the reader turns it on once or picks
/// Don't show again. Read at mount, so the card it was turned on under keeps it
/// and later cards do not. Absent where the bot's agent takes no such
/// permission (`autoMerge` undefined). Drawn to the "Auto merge" boards in
/// Paper ("Wain — Design System" › Desktop).
export default function AutoMergeHint({ bot }: { bot: Bot }) {
  const [hidden, setHidden] = useState(autoMergeHintHidden);
  // Turned on here, so this strip stays to show it took.
  const [here, setHere] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = bot.autoMerge === true;
  useEffect(() => {
    if (on) hideAutoMergeHint();
  }, [on]);
  if (bot.autoMerge === undefined || hidden || (on && !here)) return null;
  const id = `auto-merge-hint-${bot.id}`;
  const toggle = (next: boolean) => {
    setError(null);
    // Set before the write lands, so the strip never drops for the frame
    // where the bot reads on and `here` is not yet set; the effect above
    // hides later strips once it is on.
    if (next) setHere(true);
    setAutoMerge(bot, next).catch((e) => {
      setHere(false);
      setError(String(e));
    });
  };
  return (
    <div className={cn("flex min-h-7 w-full items-center gap-2.5 pl-3.5 text-ui", CARD_SWITCH)}>
      <label
        htmlFor={id}
        className={cn(
          "min-w-0 flex-1 cursor-pointer leading-[18px]",
          error ? "text-destructive" : on ? "text-foreground" : "text-muted-foreground",
        )}
        title={error ?? undefined}
      >
        {error
          ? "Couldn't change Auto merge"
          : on
            ? "Next time, 👍 finished work and your bot takes it from there"
            : "Let your bot merge work you've approved"}
      </label>
      <Switch id={id} checked={on} onCheckedChange={toggle} />
      {!here && (
        <Button
          variant="ghost"
          size="xs"
          className="font-medium text-muted-foreground"
          onClick={() => {
            hideAutoMergeHint();
            setHidden(true);
          }}
        >
          Don't show again
        </Button>
      )}
    </div>
  );
}
