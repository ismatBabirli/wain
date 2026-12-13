import { COMPACT_PHASE_TEXT, type CompactPhase } from "@/lib/compactPhase";

/// The dock line while a cold send compacts first (#515): a small sun glyph
/// — the board's loader — and the phase in words. It sits above the composer
/// card where the pending notices sit, and says nothing a screen reader
/// hasn't already heard from the live region beside it.
export default function CompactPhaseLine({ phase }: { phase: CompactPhase }) {
  return (
    <div className="mb-2 flex min-h-[22px] items-center gap-2 px-1" aria-hidden>
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        className="shrink-0 animate-[spin_3s_linear_infinite] text-muted-foreground"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 3v4m0 10v4m-9-9h4m10 0h4M6 6l2 2m8 8 2 2M6 18l2-2m8-8 2-2" />
      </svg>
      <span className="min-w-0 truncate text-ui text-muted-foreground">{COMPACT_PHASE_TEXT[phase]}</span>
    </div>
  );
}
