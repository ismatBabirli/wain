import type { Ref } from "react";

import { cn } from "@/lib/utils";

/// Where unread messages begin, as a messenger marks it. The ref lands on the
/// row itself so a chat can tell when the reader has reached it.
export function NewDivider({ ref, className }: { ref?: Ref<HTMLDivElement>; className?: string }) {
  return (
    <div
      ref={ref}
      role="separator"
      aria-label="New messages"
      data-bot-passing
      data-new-divider
      className={cn("flex items-center gap-3", className)}
    >
      <span className="h-px flex-1 bg-border" />
      <span className="text-[11px] font-medium tracking-wide text-muted-foreground">New messages</span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}
