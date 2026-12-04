import { BellOff, BellRing } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { chatSetting, useNotifyVersion } from "@/lib/notifySettings";
import { markWords, modeLabel } from "@/lib/notifyWords";
import type { ServerId } from "@/lib/transport";
import { cn } from "@/lib/utils";

/// The bell after a chat's name when it has its own notification setting
/// (#224, A1): crossed out for Muted and Muted completely, with rays for
/// Everything. Hovering the glyph alone explains it (B1); it is no control.
/// `botId` makes a bot's setting count for its chat.
export default function ChatNotifyMark({
  server,
  sessionId,
  botId,
  className,
}: {
  server: ServerId;
  sessionId: string | undefined;
  botId?: string;
  className?: string;
}) {
  useNotifyVersion();
  const setting = sessionId || botId ? chatSetting(server, sessionId ?? "", botId) : undefined;
  if (!setting) return null;
  const Icon = setting.mode === "everything" ? BellRing : BellOff;
  const { title, body } = markWords(setting);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label={modeLabel(setting)}
          className={cn("inline-flex shrink-0 text-muted-foreground", className)}
        >
          <Icon className="size-3" strokeWidth={2} />
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-[300px] flex-col items-start gap-0.5">
        <span className="font-medium">{title}</span>
        <span>{body}</span>
      </TooltipContent>
    </Tooltip>
  );
}
