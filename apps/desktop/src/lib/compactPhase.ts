import type { AgentEventPayload } from "@/types/events";

/// Where a compact-first send stands (#515): the server compacts a cold chat
/// before the prompt goes out, which takes seconds the reader used to sit
/// through staring at a provisional bubble. The composer dock draws the
/// phase; a screen reader hears each transition once. Focus never moves.
export type CompactPhase = "compacting" | "sending" | "failed";

export const COMPACT_PHASE_TEXT: Record<CompactPhase, string> = {
  compacting: "Compacting before sending…",
  sending: "Sending…",
  failed: "Couldn’t compact. Sending with full context…",
};

export const COMPACT_ANNOUNCEMENTS: Record<CompactPhase, string> = {
  compacting: "Compacting before sending.",
  sending: "Compaction complete. Sending message.",
  failed: "Couldn’t compact. Sending with full context.",
};

/// One in-flight send being watched for a compact-first. `kickoffAt` is when
/// Wain's own `/compact` prompt landed; pi closes a synthetic turn the
/// instant its compaction starts, so a `turn_completed` inside the grace
/// below is that close, not a failure.
export interface CompactSend {
  phase: CompactPhase | null;
  kickoffAt: number | null;
}

const TURN_CLOSE_GRACE_MS = 2_000;

/// One step of the inference, pure so the transitions pin in a test. The
/// server blocks the send until the compaction settles, so the events of one
/// send arrive in order: Wain's hidden `/compact`, the boundary or the
/// compact turn's end, then the reader's own message accepting the send.
/// Anything else — a timer compaction with no send in flight, a relayed
/// message — leaves the state alone, because the caller only asks while a
/// send of the reader's own is out.
export function compactPhaseStep(
  cur: CompactSend,
  payload: AgentEventPayload,
  now: number,
): { next: CompactSend | null; announcement?: CompactPhase } {
  if (payload.type === "user_message") {
    if (payload.kickoff) {
      if (cur.phase === null && payload.text.trim() === "/compact") {
        return {
          next: { phase: "compacting", kickoffAt: now },
          announcement: "compacting",
        };
      }
      return { next: cur };
    }
    // The reader's own message landed: the send is accepted, whatever the
    // compaction did. Still compacting here means no boundary and no ended
    // turn ever announced themselves — the failure is only knowable now.
    if (cur.phase === "compacting") {
      return { next: null, announcement: "failed" };
    }
    return { next: null };
  }
  if (cur.phase === "compacting" || cur.phase === "failed") {
    if (payload.type === "context_compacted") {
      // A compaction that failed (#532) is not the boundary that lets the
      // send proceed compacted — it proceeds full, which is the `failed`
      // phase's whole sentence.
      if (payload.error) {
        return {
          next: { phase: "failed", kickoffAt: cur.kickoffAt },
          announcement: cur.phase === "compacting" ? "failed" : undefined,
        };
      }
      return {
        next: { phase: "sending", kickoffAt: cur.kickoffAt },
        announcement: cur.phase === "compacting" ? "sending" : undefined,
      };
    }
    if (
      payload.type === "turn_completed" &&
      cur.phase === "compacting" &&
      cur.kickoffAt !== null &&
      now - cur.kickoffAt >= TURN_CLOSE_GRACE_MS
    ) {
      return {
        next: { phase: "failed", kickoffAt: cur.kickoffAt },
        announcement: "failed",
      };
    }
  }
  return { next: cur };
}
