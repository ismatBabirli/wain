import { cn } from "@/lib/utils";
import type { CloudBotLine } from "@/types/events";

/// The one line a bot's Cloud machine says in its chat (#258), at the foot of
/// the transcript: waiting for a machine, its org off Plus or Pro or out of
/// time, its disk full, and the deletion coming or done. `compact` is the
/// Bots card's take, inside a row.
export default function CloudBotLineRow({ line, compact = false }: { line: CloudBotLine; compact?: boolean }) {
  const text = compact ? "text-ui leading-4" : "text-[13px] leading-[18px]";
  if (line.kind === "deletes") {
    return (
      <div
        className={cn(
          "flex items-start gap-2 self-start bg-[color-mix(in_oklab,var(--color-accent-command)_16%,transparent)]",
          compact ? "rounded-md px-2.5 py-2" : "max-w-[560px] rounded-lg px-3 py-2",
        )}
      >
        <BotLineIcon kind={line.kind} className={compact ? "mt-px" : "mt-0.5"} />
        <p className={cn("min-w-0 text-foreground", text)}>{line.text}</p>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex gap-2",
        line.kind === "deleted" ? "items-start" : "items-center",
        compact ? "rounded-md bg-[var(--fill-soft,var(--muted))] px-2.5 py-2" : "max-w-[560px]",
      )}
    >
      <BotLineIcon kind={line.kind} className={line.kind === "deleted" ? (compact ? "mt-px" : "mt-0.5") : undefined} />
      <p className={cn("min-w-0 text-muted-foreground", text)}>{line.text}</p>
    </div>
  );
}

/// Each line's 14px mark, the board's: a clock while waiting, a warning
/// before the deletion, a bin after it, a pause for a skipped routine, and an
/// i for the rest.
export function BotLineIcon({ kind, className }: { kind: string; className?: string }) {
  const stroke = kind === "deletes" ? "var(--color-accent-command)" : "var(--muted-foreground)";
  return (
    <svg viewBox="0 0 24 24" className={cn("size-3.5 shrink-0", className)} aria-hidden>
      {kind === "deletes" ? (
        <>
          <path d="M12 3.2 22 20.5H2Z" fill="none" stroke={stroke} strokeWidth="2.2" strokeLinejoin="round" />
          <path d="M12 10v4.6M12 17.2v.1" fill="none" stroke={stroke} strokeWidth="2.2" strokeLinecap="round" />
        </>
      ) : kind === "deleted" ? (
        <path d="M4 6.5h16M9.5 6.5V4.2h5v2.3M6.5 6.5l.9 13.3h9.2l.9-13.3" fill="none" stroke={stroke} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <>
          <circle cx="12" cy="12" r="9" fill="none" stroke={stroke} strokeWidth="2.2" />
          {kind === "waiting" ? (
            <path d="M12 7v5l3 2" fill="none" stroke={stroke} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          ) : kind === "skipped" ? (
            <path d="M10 8.5v7M14 8.5v7" fill="none" stroke={stroke} strokeWidth="2.2" strokeLinecap="round" />
          ) : (
            <path d="M12 11v5.5M12 7.6v.1" fill="none" stroke={stroke} strokeWidth="2.4" strokeLinecap="round" />
          )}
        </>
      )}
    </svg>
  );
}
