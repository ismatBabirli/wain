import { cn } from "@/lib/utils";

/// A Cloud task's standing line (#256): over the composer while the org pays
/// nothing and its saved task counts down to deletion (`warn`), or in place of
/// the composer once Wain deleted it (`gone`), since nothing sent there could run.
export function CloudBanner({ tone, text }: { tone: "warn" | "gone"; text: string }) {
  return (
    <div
      className={cn(
        "flex items-center gap-2.5 rounded-lg px-4 text-ui text-foreground",
        tone === "warn"
          ? "mb-2 min-h-9 bg-[color-mix(in_oklab,var(--color-accent-command)_16%,transparent)] py-2"
          : "min-h-11 rounded-xl bg-accent py-3",
      )}
    >
      <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-hidden>
        {tone === "warn" ? (
          <path
            fillRule="evenodd"
            d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 5h2v6.2h-2Zm0 8h2v2h-2Z"
            fill="var(--color-accent-command)"
          />
        ) : (
          <path
            fillRule="evenodd"
            d="M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19Zm-1 4.5h2v2h-2Zm0 3.8h2v6.7h-2Z"
            fill="var(--muted-foreground)"
          />
        )}
      </svg>
      <p className="min-w-0">{text}</p>
    </div>
  );
}
