import { describe, expect, it } from "vitest";

import { botRows, chatItems, type BotSegment } from "@/lib/botTranscript";
import { botNewest, botPlaces, firstUnreadRow, firstUnreadTurn, sessionNewest } from "@/lib/readMark";
import type { AgentEvent, AgentEventPayload, ReadMark } from "@/types/events";
import type { Turn } from "@/lib/transcript";

let seq = 0;
const ev = (sessionId: string, payload: AgentEventPayload, ts = `2026-01-01T00:00:${String(seq).padStart(2, "0")}Z`) =>
  ({ id: `e${seq}`, sessionId, seq: seq++, ts, subagent: null, payload }) as unknown as AgentEvent;

const user = (session: string, text: string) =>
  ev(session, { type: "user_message", text, images: [], issues: [], baseline: null, queued: false, from: null, cwd: null, kickoff: false } as AgentEventPayload);
const said = (session: string, text: string) =>
  ev(session, { type: "assistant_text", block: null, text } as AgentEventPayload);

const segment = (sessionId: string, events: AgentEvent[]): BotSegment =>
  ({ sessionId, harness: "claude_code", created: "2026-01-01T00:00:00Z", events }) as BotSegment;

const mark = (sessionId: string, at: number): ReadMark => ({ sessionId, seq: at, ts: "" });

describe("read marks", () => {
  it("draws the divider above the first row past the saved mark", () => {
    const events = [user("s1", "one"), said("s1", "two"), user("s1", "three"), said("s1", "four")];
    const segments = [segment("s1", events)];
    const rows = botRows(chatItems(segments));
    const places = botPlaces(segments);

    expect(firstUnreadRow(rows, places, null, ["s1"])).toBeNull();
    const at = events[1].seq;
    expect(firstUnreadRow(rows, places, mark("s1", at), ["s1"])).toBe("e2");
    expect(firstUnreadRow(rows, places, mark("s1", events[3].seq), ["s1"])).toBeNull();
  });

  it("orders a bot chat's sessions by the chat, not the seq", () => {
    const segments = [segment("old", [said("old", "early")]), segment("new", [said("new", "late")])];
    const rows = botRows(chatItems(segments));
    const places = botPlaces(segments);
    // A mark in the older session leaves the newer one unread, whatever its seq.
    const later = segments[1].events[0].id;
    expect(firstUnreadRow(rows, places, mark("old", 999), ["old", "new"])).toBe(later);
  });

  it("ignores a mark from another session in a task transcript", () => {
    const turn = (key: string, event: AgentEvent) => ({ key, prompt: event, work: [], cards: [], completed: null }) as unknown as Turn;
    const a = user("s1", "one");
    const b = said("s1", "two");
    expect(firstUnreadTurn([turn("t1", a), turn("t2", b)], mark("s1", a.seq), "s1")).toBe("t2");
    expect(firstUnreadTurn([turn("t1", a), turn("t2", b)], mark("other", 0), "s1")).toBeNull();
  });

  it("reads each conversation's newest place", () => {
    const segments = [segment("s1", [user("s1", "one"), said("s1", "two")])];
    expect(botNewest(segments)?.sessionId).toBe("s1");
    expect(botNewest([])).toBeNull();
    expect(sessionNewest([])).toBeNull();
  });
});
