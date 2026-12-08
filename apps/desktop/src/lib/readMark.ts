import { botItems, itemKey, type BotRow, type BotSegment } from "@/lib/botTranscript";
import type { Turn } from "@/lib/transcript";
import type { AgentEvent, ReadMark } from "@/types/events";

/// A place in a conversation as its log orders it: the session, the event seq
/// there, and the event's time for the one comparison seq cannot make across
/// sessions.
export type Place = { sessionId: string; seq: number; ts: string };

const placeOf = (event: AgentEvent): Place => ({
  sessionId: event.sessionId,
  seq: event.seq,
  ts: event.ts,
});

/// The seq of the newest event at or before `ts`. Items built out of a command
/// carry only its time, so the log is asked where that was.
function seqAt(events: readonly AgentEvent[], ts: string): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].ts <= ts) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? 0 : events[lo - 1].seq;
}

/// Where each drawn item of a bot chat sits in its log. An item made of an
/// event takes it; one folded out of a command takes the newest event before
/// its time.
export function botPlaces(segments: readonly BotSegment[]): Map<string, Place> {
  const places = new Map<string, Place>();
  for (const segment of segments) {
    for (const item of botItems(segment.events)) {
      const event = "event" in item ? item.event : null;
      const ts = event?.ts ?? ("ts" in item ? item.ts : undefined);
      places.set(itemKey(item), event ? placeOf(event) : {
        sessionId: segment.sessionId,
        seq: ts ? seqAt(segment.events, ts) : 0,
        ts: ts ?? segment.created,
      });
    }
  }
  return places;
}

/// The newest place a bot chat holds, across every drawn session.
export function botNewest(segments: readonly BotSegment[]): Place | null {
  for (let i = segments.length - 1; i >= 0; i--) {
    const tail = segments[i].events.at(-1);
    if (tail) return placeOf(tail);
  }
  return null;
}

/// The newest place a session holds.
export function sessionNewest(events: readonly AgentEvent[]): Place | null {
  const tail = events.at(-1);
  return tail ? placeOf(tail) : null;
}

/// Whether `place` is past `mark`. Inside one session seq is exact; across
/// sessions the chat's own order decides, and a mark from a session no longer
/// drawn falls back to time.
export function past(place: Place, mark: ReadMark, rank: ReadonlyMap<string, number>): boolean {
  const a = rank.get(place.sessionId);
  const b = rank.get(mark.sessionId);
  if (a !== undefined && b !== undefined) return a > b || (a === b && place.seq > mark.seq);
  if (place.sessionId === mark.sessionId) return place.seq > mark.seq;
  return Date.parse(place.ts) > Date.parse(mark.ts);
}

const rowKey = (row: BotRow): string => ("key" in row ? row.key : row.event.id);

/// The first bot-chat row holding something past `mark`, or null where the
/// reader is caught up. A null mark draws no divider: a first visit has none.
export function firstUnreadRow(
  rows: readonly BotRow[],
  places: ReadonlyMap<string, Place>,
  mark: ReadMark | null,
  order: readonly string[],
): string | null {
  if (!mark) return null;
  const rank = new Map(order.map((id, i) => [id, i]));
  for (const row of rows) {
    const keys = row.kind === "talk" ? row.items.map(itemKey) : [rowKey(row)];
    if (keys.some((key) => {
      const place = places.get(key);
      return !!place && past(place, mark, rank);
    })) return rowKey(row);
  }
  return null;
}

/// The first turn holding something past `mark`. A mark from another session
/// is ignored: a fork's or an earlier chat's says nothing about this log.
export function firstUnreadTurn(turns: readonly Turn[], mark: ReadMark | null, sessionId: string): string | null {
  if (!mark || mark.sessionId !== sessionId) return null;
  for (const turn of turns) {
    if (turnSeq(turn) > mark.seq) return turn.key;
  }
  return null;
}

/// The highest seq a turn draws, its closing event included.
function turnSeq(turn: Turn): number {
  let max = 0;
  const take = (event: AgentEvent | null | undefined) => {
    if (event) max = Math.max(max, event.seq);
  };
  take(turn.prompt);
  for (const item of turn.work) {
    if ("calls" in item) item.calls.forEach(take);
    else take(item);
  }
  turn.cards.forEach(take);
  take(turn.completed);
  return max;
}
