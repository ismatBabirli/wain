import { describe, expect, it } from "vitest";

import {
  carriedPreview,
  carryImages,
  carryPreviews,
  isProvisional,
  isReaderPrompt,
  nextMainSeq,
  provisionalId,
  retireOldestProvisional,
  rowId,
  takeOverLogged,
} from "@/lib/provisional";
import type { AgentEvent, ImageRef, Subagent } from "@/types/events";

/// Only the fields these rules read are filled — `seq`, `subagent` and the id.
/// The payload has no bearing on any of them.
function event(id: string, seq: number, subagent: Subagent | null = null): AgentEvent {
  return {
    id,
    sessionId: "s",
    harness: "claude_code",
    seq,
    ts: "2026-09-16T00:00:00Z",
    turnId: null,
    subagent,
    payload: {
      type: "user_message",
      text: "hi",
      images: [],
      issues: [],
      baseline: null,
      queued: false,
      from: null,
      cwd: null,
    },
    raw: null,
  } as AgentEvent;
}

const sub = (id: string): Subagent => ({ id, label: null });

describe("nextMainSeq", () => {
  it("starts at 0 for a session with no events", () => {
    expect(nextMainSeq([])).toBe(0);
  });

  it("lands past the newest main-thread event", () => {
    expect(nextMainSeq([event("a", 40), event("b", 41)])).toBe(42);
  });

  // The regression: a subagent's `seq` is its own counter starting at 0, so
  // reading the tail event put a prompt typed at main-thread 41 in at 1.
  it("ignores a subagent event appended last", () => {
    const events = [event("a", 41), event("t", 1, sub("task-1"))];
    expect(nextMainSeq(events)).toBe(42);
  });

  it("ignores subagent events however high their own counter has got", () => {
    const events = [event("a", 5), event("t", 900, sub("task-1"))];
    expect(nextMainSeq(events)).toBe(6);
  });
});

describe("retireOldestProvisional", () => {
  it("takes the first provisional and leaves the rest", () => {
    const events = [event("real", 1), event("provisional:a", 2), event("provisional:b", 3)];
    expect(retireOldestProvisional(events, event("u", 4)).map((e) => e.id)).toEqual([
      "real",
      "provisional:b",
    ]);
  });

  it("hands the real prompt the provisional one's row", () => {
    const real = event("real-row", 4);
    retireOldestProvisional([event("provisional:row", 4)], real);
    expect(rowId(real)).toBe("provisional:row");
    expect(rowId(event("other", 5))).toBe("other");
  });

  it("returns the list untouched where there is none", () => {
    const events = [event("real", 1)];
    expect(retireOldestProvisional(events, event("u", 2))).toBe(events);
  });
});

describe("provisionalId", () => {
  it("mints a fresh id per send, each recognised as provisional", () => {
    const a = provisionalId();
    const b = provisionalId();
    expect(a).not.toBe(b);
    expect(isProvisional(event(a, 0))).toBe(true);
    expect(isProvisional(event("real", 0))).toBe(false);
  });
});

/// A prompt carrying these pictures.
function withImages(id: string, images: ImageRef[], seq = 1): AgentEvent {
  const e = event(id, seq);
  return { ...e, payload: { ...e.payload, images } } as AgentEvent;
}

/// The same prompt saying `text`.
function withText(e: AgentEvent, text: string): AgentEvent {
  return { ...e, payload: { ...e.payload, text } } as AgentEvent;
}

/// A prompt relayed from another session rather than typed by the reader.
function relayed(id: string, seq: number): AgentEvent {
  const e = event(id, seq);
  return { ...e, payload: { ...e.payload, from: { sessionId: "x", title: "x", machine: null } } } as AgentEvent;
}

const preview = (n: number): ImageRef => ({ path: null, url: `data:image/png;base64,${n}`, mimeType: "image/png" });
const archivedAt = (name: string) => `/home/u/.wain/attachments/s/${name}`;
const archived = (name: string): ImageRef => ({ path: archivedAt(name), url: null, mimeType: "image/png" });

describe("isReaderPrompt", () => {
  it("is the reader's own prompt alone", () => {
    expect(isReaderPrompt(event("u", 1))).toBe(true);
    expect(isReaderPrompt(event("t", 1, sub("task-1")))).toBe(false);
    expect(isReaderPrompt(relayed("r", 1))).toBe(false);
  });
});

describe("carryPreviews", () => {
  it("gives each archived picture the preview drawn at the same place", () => {
    const real = withImages("real", [archived("a.png"), archived("b.png")]);
    retireOldestProvisional([withImages("provisional:x", [preview(1), preview(2)])], real);
    expect(carriedPreview(archivedAt("a.png"))).toBe("data:image/png;base64,1");
    expect(carriedPreview(archivedAt("b.png"))).toBe("data:image/png;base64,2");
  });

  it("carries nothing where the counts say the two are not one send", () => {
    carryPreviews(withImages("provisional:x", [preview(3)]), withImages("real", [archived("c.png"), archived("d.png")]));
    expect(carriedPreview(archivedAt("c.png"))).toBeUndefined();
  });

  it("carries nothing onto a prompt that says something else", () => {
    const other = withImages("real", [archived("f.png")]);
    const from = withImages("provisional:x", [preview(4)]);
    carryPreviews({ ...from, payload: { ...from.payload, text: "mine" } } as AgentEvent, other);
    expect(carriedPreview(archivedAt("f.png"))).toBeUndefined();
    // "hi" starts "hint", but the server only ever adds a line after the text.
    carryPreviews(from, withText(withImages("real", [archived("g.png")]), "hint"));
    expect(carriedPreview(archivedAt("g.png"))).toBeUndefined();
  });

  it("carries onto the text logged with mentions or tags after it", () => {
    carryPreviews(withImages("provisional:x", [preview(5)]), withText(withImages("real", [archived("h.png")]), "hi\n@/tmp/notes.md"));
    expect(carriedPreview(archivedAt("h.png"))).toBe("data:image/png;base64,5");
  });

  it("carries a send of pictures alone only onto a prompt with no text", () => {
    const from = withText(withImages("provisional:x", [preview(6)]), "");
    carryPreviews(from, withText(withImages("real", [archived("i.png")]), "from the phone"));
    expect(carriedPreview(archivedAt("i.png"))).toBeUndefined();
    carryPreviews(from, withText(withImages("real", [archived("j.png")]), ""));
    expect(carriedPreview(archivedAt("j.png"))).toBe("data:image/png;base64,6");
  });

  it("carries only a `data:` preview, never another URL", () => {
    carryImages([{ path: null, url: "https://example.com/e.png", mimeType: null }], withImages("real", [archived("e.png")]));
    expect(carriedPreview(archivedAt("e.png"))).toBeUndefined();
  });

  it("keeps a dozen, dropping the oldest", () => {
    for (let n = 0; n < 13; n++) carryImages([preview(n)], withImages("real", [archived(`cap${n}.png`)]));
    expect(carriedPreview(archivedAt("cap0.png"))).toBeUndefined();
    expect(carriedPreview(archivedAt("cap12.png"))).toBe("data:image/png;base64,12");
  });
});

describe("takeOverLogged", () => {
  it("pairs two sends still out with their own prompts, in order", () => {
    const held = [
      event("seen", 3),
      withImages("provisional:one", [preview(21)], 4),
      withImages("provisional:two", [preview(22)], 5),
    ];
    const logged = [
      event("seen", 3),
      withImages("first", [archived("one.png")], 4),
      withImages("second", [archived("two.png")], 6),
    ];
    takeOverLogged(held, logged);
    // A second pass, as a React updater gets, pairs them the same way.
    takeOverLogged(held, logged);
    expect(rowId(logged[1])).toBe("provisional:one");
    expect(rowId(logged[2])).toBe("provisional:two");
    expect(carriedPreview(archivedAt("one.png"))).toBe("data:image/png;base64,21");
    expect(carriedPreview(archivedAt("two.png"))).toBe("data:image/png;base64,22");
  });

  it("skips a prompt that is not the reader's", () => {
    const relay = relayed("relay", 7);
    const mine = withImages("mine", [archived("three.png")], 8);
    takeOverLogged([withImages("provisional:three", [preview(23)], 7)], [relay, mine]);
    expect(rowId(relay)).toBe("relay");
    expect(rowId(mine)).toBe("provisional:three");
  });
});
