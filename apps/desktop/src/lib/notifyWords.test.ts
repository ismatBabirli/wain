import { describe, expect, it } from "vitest";

import { markWords, modeLabel, setLine } from "@/lib/notifyWords";
import type { ChatSetting } from "@/types/events";

const at = (h: number, m: number) => new Date(2026, 11, 4, h, m).toISOString();
const muted: ChatSetting = { chat: "bot:d", mode: "muted", since: at(13, 40), until: null, by: "Wain Bot" };

describe("notify words", () => {
  it("names the state and since when, as the tooltip boards do", () => {
    expect(markWords(muted)).toEqual({
      title: "Muted since 4 Dec",
      body: "Questions and approvals still come through. You asked Wain Bot. Ask any bot to change it.",
    });
    expect(markWords({ ...muted, mode: "mutedCompletely" }).body).toMatch(/^Nothing notifies you, not even questions/);
  });

  it("a timed one says until when, and when it was asked", () => {
    const timed = { ...muted, until: at(15, 40) };
    expect(markWords(timed).title).toMatch(/^Muted until 15.40$/);
    expect(markWords(timed).body).toMatch(/You asked Wain Bot at 13.40\./);
    expect(modeLabel(timed)).toMatch(/^Muted until 15.40$/);
  });

  it("the chat line says what changed and for which chat", () => {
    expect(setLine("muted", "Designer")).toBe("Muted Designer");
    expect(setLine("everything", "Fix the login loop")).toBe("Everything from Fix the login loop");
    expect(setLine(null, "Designer")).toBe("Back to your settings for Designer");
  });
});
