import { Check, ChevronDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { botSpacesOn, serverOfBot } from "@/lib/bots";
import { serverName } from "@/lib/servers";
import type { Bot } from "@/types/events";

/// Uses the same space choices as Settings, including a way to clear the tag.
export function BotSpacePicker({ spaces, value, onChange, disabled, blocked }: {
  spaces: readonly string[];
  value: string | null;
  onChange: (space: string | null) => void;
  disabled?: boolean;
  blocked?: string;
}) {
  if (!spaces.length && value === null) return null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={disabled} aria-label="Space">
          {value ?? "No space"} <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={value ?? ""} onValueChange={(next) => onChange(next || null)}>
          <DropdownMenuRadioItem value="">No space</DropdownMenuRadioItem>
          {blocked && <p className="px-2 py-1 text-ui text-muted-foreground">{blocked}</p>}
          {!blocked && spaces.map((space) => <DropdownMenuRadioItem key={space} value={space}>{space}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/// Moves a bot through its own server, with its current choice marked.
export function MoveToSpace({ bot, spaces, onMove }: {
  bot: Bot;
  spaces: readonly string[];
  onMove: (space: string | null) => void;
}) {
  const server = serverOfBot(bot);
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger className="text-ui">Move to space</ContextMenuSubTrigger>
      <ContextMenuSubContent>
        {botSpacesOn(server) ? [null, ...spaces].map((space) => {
          const selected = (bot.space ?? null) === space;
          return (
            <ContextMenuItem key={space ?? ""} className="text-ui" onSelect={() => !selected && onMove(space)}>
              {space ?? "No space"}
              {selected && <Check className="ml-auto" />}
            </ContextMenuItem>
          );
        }) : <ContextMenuItem disabled>Update {serverName(server)} to move its bots</ContextMenuItem>}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
