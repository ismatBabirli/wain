import { opensTurn } from "@/lib/botTranscript";
import type { AgentEvent } from "@/types/events";

type Page = { events: AgentEvent[]; olderBefore: number | null };

/// `page` read on upward until it opens on a turn's prompt or the log's top.
/// A server bounds each read by bytes (#204), so a turn larger than one read
/// arrives in several; landed short, its header would count some of its work
/// under no prompt. `above` reads the page ending at a byte.
export async function toTurnStart<P extends Page>(page: P, above: (before: number) => Promise<Page>): Promise<P> {
  let { events, olderBefore } = page;
  while (olderBefore != null && !opensTurn(events[0])) {
    const older = await above(olderBefore);
    // A read that moved nothing would ask forever.
    if (older.olderBefore != null && older.olderBefore >= olderBefore) break;
    events = [...older.events, ...events];
    olderBefore = older.olderBefore;
  }
  return { ...page, events, olderBefore };
}

/// How a transcript asks for the turns above its loaded tail. A module slot,
/// like `setIssueOpener`, because the transcript is drawn in three places and
/// the log lives in `useSessions`.
let loader: (sessionId: string, turns?: number) => void = () => {};

export function setOlderLoader(load: (sessionId: string, turns?: number) => void) {
  loader = load;
}

/// `turns` widens the page, for a reader hunting further back than a scroll.
export function loadOlder(sessionId: string, turns?: number) {
  loader(sessionId, turns);
}

let callReader: (sessionId: string, callId: string) => void = () => {};

export function setCallReader(read: (sessionId: string, callId: string) => void) {
  callReader = read;
}

/// Asks for one tool call's whole events, for a row whose body a first frame
/// cut (`isCut`) and which now needs it. Nothing else of the transcript is read.
export function completeCall(sessionId: string, callId: string) {
  callReader(sessionId, callId);
}

let dropper: (sessionId: string, keepFrom?: string) => void = () => {};

export function setOlderDropper(drop: (sessionId: string, keepFrom?: string) => void) {
  dropper = drop;
}

/// Lets go of the pages read above event `keepFrom`, as far as one began, or
/// above the tail it opened on with none named, so a transcript read back and
/// left holds its tail again. Read again on scroll.
export function dropOlder(sessionId: string, keepFrom?: string) {
  dropper(sessionId, keepFrom);
}
