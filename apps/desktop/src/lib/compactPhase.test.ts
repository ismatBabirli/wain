import { describe, expect, it } from "vitest";

import { compactPhaseStep, type CompactSend } from "./compactPhase";
import type { AgentEventPayload } from "@/types/events";

const idle: CompactSend = { phase: null, kickoffAt: null };

const kickoff = (text = "/compact"): AgentEventPayload =>
  ({ type: "user_message", text, kickoff: true }) as AgentEventPayload;
const own = (): AgentEventPayload =>
  ({ type: "user_message", text: "hello", kickoff: false }) as AgentEventPayload;
const boundary = (): AgentEventPayload =>
  ({ type: "context_compacted", reason: "before_sending" }) as AgentEventPayload;
const failedBoundary = (): AgentEventPayload =>
  ({
    type: "context_compacted",
    reason: "before_sending",
    error: "Auto-compaction failed: prompt is too long",
  }) as AgentEventPayload;
const ended = (): AgentEventPayload => ({ type: "turn_completed" }) as AgentEventPayload;

describe("compactPhaseStep", () => {
  it("walks compacting → sending → accepted", () => {
    const start = compactPhaseStep(idle, kickoff(), 1_000);
    expect(start).toEqual({ next: { phase: "compacting", kickoffAt: 1_000 }, announcement: "compacting" });

    const sent = compactPhaseStep(start.next!, boundary(), 3_000);
    expect(sent).toEqual({ next: { phase: "sending", kickoffAt: 1_000 }, announcement: "sending" });

    expect(compactPhaseStep(sent.next!, own(), 4_000)).toEqual({ next: null });
  });

  it("a compact turn ending with no boundary is the fallback", () => {
    const start = compactPhaseStep(idle, kickoff(), 0).next!;
    const failed = compactPhaseStep(start, ended(), 5_000);
    expect(failed).toEqual({ next: { phase: "failed", kickoffAt: 0 }, announcement: "failed" });
    // Accepted right after: no second announcement.
    expect(compactPhaseStep(failed.next!, own(), 6_000)).toEqual({ next: null });
  });

  it("a failed compaction is the fallback, at once", () => {
    const start = compactPhaseStep(idle, kickoff(), 0).next!;
    const failed = compactPhaseStep(start, failedBoundary(), 3_000);
    expect(failed).toEqual({ next: { phase: "failed", kickoffAt: 0 }, announcement: "failed" });
    expect(compactPhaseStep(failed.next!, own(), 6_000)).toEqual({ next: null });
  });

  it("pi's instant synthetic close is not a failure", () => {
    const start = compactPhaseStep(idle, kickoff(), 1_000).next!;
    expect(compactPhaseStep(start, ended(), 1_050)).toEqual({ next: start });
    // And its boundary afterwards still reads as success.
    expect(compactPhaseStep(start, boundary(), 9_000).announcement).toBe("sending");
  });

  it("a boundary after a failure flips to sending silently", () => {
    const failed: CompactSend = { phase: "failed", kickoffAt: 0 };
    expect(compactPhaseStep(failed, boundary(), 9_000)).toEqual({
      next: { phase: "sending", kickoffAt: 0 },
    });
  });

  it("acceptance while still compacting announces the fallback once", () => {
    const start: CompactSend = { phase: "compacting", kickoffAt: 0 };
    expect(compactPhaseStep(start, own(), 9_000)).toEqual({ next: null, announcement: "failed" });
  });

  it("ignores other prompts and unrelated events", () => {
    expect(compactPhaseStep(idle, kickoff("hi"), 0)).toEqual({ next: idle });
    expect(compactPhaseStep(idle, boundary(), 0)).toEqual({ next: idle });
    expect(compactPhaseStep(idle, own(), 0)).toEqual({ next: null });
    const start: CompactSend = { phase: "compacting", kickoffAt: 0 };
    expect(
      compactPhaseStep(start, { type: "assistant_text", text: "hi" } as AgentEventPayload, 1_000),
    ).toEqual({ next: start });
  });
});
