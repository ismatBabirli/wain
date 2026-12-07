import { Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { DismissedPr } from "@/types/events";

/// The way back to a dismissed pull request (#376): a menu of what this session
/// put away, each restoring by URL, the identity the dismissal was written
/// under. Nothing when nothing is dismissed, so callers draw no control.
///
/// `labelled` is the empty state's full button; the tab row takes the icon.
export default function AttachPrMenu({
  dismissed,
  onRestore,
  labelled = false,
}: {
  dismissed: readonly DismissedPr[];
  onRestore?: (url: string) => void;
  labelled?: boolean;
}) {
  if (!dismissed.length || !onRestore) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {labelled ? (
          <Button variant="outline" size="sm" className="h-7">
            <Plus />
            Attach pull request
          </Button>
        ) : (
          <Button variant="ghost" size="icon-xs" aria-label="Attach pull request" title="Attach pull request">
            <Plus className="size-3.5" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-80">
        {dismissed.map((pr) => (
          <DropdownMenuItem key={pr.url} onSelect={() => onRestore(pr.url)}>
            <span className="shrink-0 text-muted-foreground">#{pr.number}</span>
            <span className="truncate">{pr.title || pr.url}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
