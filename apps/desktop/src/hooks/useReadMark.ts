import { useCallback, useEffect, useRef, useState } from "react";

import { past, type Place } from "@/lib/readMark";
import { invoke, serverOfSession } from "@/lib/transport";
import type { ReadMark } from "@/types/events";

type Held = { key: string; mark: ReadMark | null };

/// One conversation's saved read position.
///
/// `mark` is what the conversation held when it was opened and stays there for
/// the visit: advancing it would take the divider away from the reader as they
/// read. It is `undefined` until the answer for *this* conversation lands, since
/// Chat stays mounted across a switch. `see` moves the stored one on, only
/// forward, and only for the visit it was asked in.
export function useReadMark(sessionId: string | null, botId?: string) {
  const key = sessionId ? `${sessionId}\0${botId ?? ""}` : null;
  const [loaded, setLoaded] = useState<Held | null>(null);
  const latest = useRef<Held | null>(null);

  useEffect(() => {
    latest.current = null;
    if (!key) return setLoaded(null);
    setLoaded(null);
    let live = true;
    invoke<ReadMark | null>("read_mark", { sessionId, botId: botId ?? null }, serverOfSession(sessionId))
      .then((mark) => {
        if (!live) return;
        latest.current = { key, mark };
        setLoaded({ key, mark });
      })
      // A server too old to know the command reads as no saved position: no
      // divider, and nothing to advance until it updates.
      .catch(() => live && setLoaded({ key, mark: null }));
    return () => {
      live = false;
    };
  }, [key, sessionId, botId]);

  const see = useCallback(
    (place: Place) => {
      if (!sessionId || !key) return;
      const held = latest.current;
      // Nothing to advance before this conversation's own mark is read.
      if (held?.key !== key) return;
      if (held.mark && !past(place, held.mark, new Map())) return;
      const next = { sessionId: place.sessionId, seq: place.seq, ts: place.ts };
      latest.current = { key, mark: next };
      void invoke<ReadMark | null>(
        "set_read_mark",
        { sessionId: next.sessionId, seq: next.seq, ts: next.ts, botId: botId ?? null },
        serverOfSession(sessionId),
      )
        .then((saved) => {
          const now = latest.current;
          if (saved && now?.key === key && (!now.mark || past(saved, now.mark, new Map()))) {
            latest.current = { key, mark: saved };
          }
        })
        .catch(() => {});
    },
    [key, sessionId, botId],
  );

  return { mark: loaded && loaded.key === key ? loaded.mark : undefined, see };
}
