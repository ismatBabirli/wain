import { useCallback, useEffect, useRef, useState } from "react";

import { past, type Place } from "@/lib/readMark";
import { invoke, serverOfSession } from "@/lib/transport";
import type { ReadMark } from "@/types/events";

/// One conversation's saved read position.
///
/// `mark` is what the conversation held when it was opened and stays there for
/// the visit: advancing it would take the divider away from the reader as they
/// read. `see` is what moves the stored one on, and only ever forward.
export function useReadMark(sessionId: string | null, botId?: string) {
  const [mark, setMark] = useState<ReadMark | null | undefined>(undefined);
  const latest = useRef<ReadMark | null>(null);
  const key = sessionId ? `${sessionId}\0${botId ?? ""}` : null;
  const bot = useRef(botId);
  bot.current = botId;

  useEffect(() => {
    latest.current = null;
    if (!key) return setMark(undefined);
    setMark(undefined);
    let live = true;
    invoke<ReadMark | null>("read_mark", { sessionId, botId: botId ?? null }, serverOfSession(sessionId))
      .then((saved) => {
        if (!live) return;
        latest.current = saved;
        setMark(saved);
      })
      // A server too old to know the command reads as no saved position: no
      // divider, and nothing to advance until it updates.
      .catch(() => live && setMark(null));
    return () => {
      live = false;
    };
  }, [key, sessionId, botId]);

  const see = useCallback(
    (place: Place) => {
      if (!sessionId) return;
      if (latest.current && !past(place, latest.current, new Map())) return;
      const next = { sessionId: place.sessionId, seq: place.seq, ts: place.ts };
      latest.current = next;
      void invoke<ReadMark | null>(
        "set_read_mark",
        { sessionId: next.sessionId, seq: next.seq, ts: next.ts, botId: bot.current ?? null },
        serverOfSession(sessionId),
      )
        .then((saved) => {
          if (saved && (!latest.current || past(saved, latest.current, new Map()))) latest.current = saved;
        })
        .catch(() => {});
    },
    [sessionId],
  );

  return { mark, see };
}
