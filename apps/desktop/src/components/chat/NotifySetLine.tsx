import { useState } from "react";
import { Undo2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { chatSetting, setChat, useNotifyVersion } from "@/lib/notifySettings";
import { setLine } from "@/lib/notifyWords";
import { serverOfSession } from "@/lib/transport";
import type { ChatMode, ChatSetting } from "@/types/events";

/// The line a bot's `wain notify set` leaves in the chat where the reader asked
/// (#224): "Notifications  Muted Designer  Undo". Undo puts back what the
/// change replaced, and shows only while the chat still holds this change, so
/// a later change or an Undo already taken leaves the line plain.
export default function NotifySetLine({
  sessionId,
  chat,
  name,
  mode,
  until,
  previous,
}: {
  sessionId: string;
  chat: string;
  name: string;
  mode: ChatMode | null;
  until?: string;
  previous?: ChatSetting;
}) {
  useNotifyVersion();
  const [busy, setBusy] = useState(false);
  const server = serverOfSession(sessionId);
  const now = chatSetting(server, chat);
  const current = mode ? now?.mode === mode && (now.until ?? null) === (until ?? null) : !now;

  const undo = () => {
    setBusy(true);
    setChat(server, chat, previous ?? null)
      .catch((e) => console.warn("[notify undo]", e))
      .finally(() => setBusy(false));
  };

  return (
    <div className="flex max-w-full items-center gap-2 text-ui">
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 text-muted-foreground">Notifications</span>
        <span className="min-w-0 truncate text-foreground/80">{setLine(mode, name, until)}</span>
      </span>
      {current && (
        <Button variant="ghost" size="xs" className="h-[22px] px-1.5 text-muted-foreground" disabled={busy} onClick={undo}>
          <Undo2 data-icon="inline-start" />
          Undo
        </Button>
      )}
    </div>
  );
}
