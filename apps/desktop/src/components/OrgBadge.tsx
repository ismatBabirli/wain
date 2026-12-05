import { badgeOf } from "@/lib/serverOrgs";
import { cn } from "@/lib/utils";

/// An org's initial on its own colour, or a dash for the servers linked to none.
/// `small` is the 14px badge a line of text carries, as "Plorigo pays" does.
export default function OrgBadge({
  org,
  small = false,
  className,
}: {
  org: { id: string; name: string } | null;
  small?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center font-semibold",
        small ? "size-3.5 rounded-[3.5px] text-[8.5px] leading-none" : "size-[18px] rounded-[5px] text-[10px] leading-3",
        org ? cn(badgeOf(org), "text-white") : "bg-(--surface-selected) text-muted-foreground",
        className,
      )}
    >
      {org ? org.name.trim()[0]?.toUpperCase() : <span className="h-[2.5px] w-2 rounded-full bg-current" />}
    </span>
  );
}
