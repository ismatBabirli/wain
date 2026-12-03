import { describe, expect, it } from "vitest";

import { toTurnStart } from "@/lib/olderPages";
import type { AgentEvent, AgentEventPayload } from "@/types/events";

let seq = 0;
const ev = (payload: Partial<AgentEventPayload> & { type: string }) =>
  ({ id: `e${seq}`, seq: seq++, subagent: null, payload }) as unknown as AgentEvent;
const prompt = () => ev({ type: "user_message", text: "go", images: [], queued: false } as never);
const work = () => ev({ type: "assistant_text", text: "step" } as never);

// A log as byte offsets: event i sits at byte i. A one-turn page ending at
// `before` opens on the turn's prompt, or holds the `size` events above it
// where the turn is longer, as a server bounding reads by bytes does.
const log = [prompt(), work(), prompt(), ...Array.from({ length: 9 }, work)];
const pageAt = (size: number) => async (before: number) => {
  let from = Math.max(0, before - size);
  for (let at = before - 1; at >= from; at--) {
    if (log[at].payload.type === "user_message") {
      from = at;
      break;
    }
  }
  return { events: log.slice(from, before), olderBefore: from > 0 ? from : null };
};

describe("toTurnStart", () => {
  it("reads on up a turn split between reads, in order, nothing twice", async () => {
    const reads: number[] = [];
    const above = async (before: number) => (reads.push(before), pageAt(3)(before));
    const tail = await pageAt(3)(log.length);
    const page = await toTurnStart(tail, above);
    expect(page.events.map((e) => e.seq)).toEqual(log.slice(2).map((e) => e.seq));
    expect(page.olderBefore).toBe(2);
    expect(reads).toEqual([9, 6, 3]);
  });

  it("leaves a page that already opens on a turn alone", async () => {
    const page = { events: log.slice(2), olderBefore: 2 };
    expect(await toTurnStart(page, () => Promise.reject(new Error("read")))).toEqual(page);
  });

  it("stops at the top of the log, and on a read that moves nothing", async () => {
    const top = await toTurnStart({ events: log.slice(1, 2), olderBefore: 1 }, pageAt(5));
    expect(top.events.map((e) => e.seq)).toEqual([log[0].seq, log[1].seq]);
    expect(top.olderBefore).toBeNull();
    const stuck = await toTurnStart({ events: log.slice(4), olderBefore: 4 }, async () => ({ events: [], olderBefore: 4 }));
    expect(stuck.events).toHaveLength(log.length - 4);
  });
});
