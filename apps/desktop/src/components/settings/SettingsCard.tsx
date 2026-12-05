import { Plus } from "lucide-react";
import type { HTMLAttributes, ReactNode, Ref } from "react";

import { useRovingGroup } from "@/components/ThemeSwatches";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ServerStatus } from "@/types/events";

/// The pieces every Settings page is built from, drawn to the "Settings — …"
/// boards in Paper ("Wain — Design System" › Desktop): a heading over a
/// filled card, rows split by an inset hairline, and notes under the page.
/// One place, so a page cannot drift a pixel from the next, and so Wain
/// Cloud's screens can be built from the same parts.

/// The boards' switch, a size up from the app's and in the ink colour: on a
/// card it is the row's whole control, and Default light's blue read as noise.
export const CARD_SWITCH =
  "[&_[data-slot=switch]]:h-[18px] [&_[data-slot=switch]]:w-8 [&_[data-slot=switch]]:p-0.5 [&_[data-slot=switch]]:data-[state=checked]:bg-foreground [&_[data-slot=switch]]:data-[state=unchecked]:bg-foreground/16 [&_[data-slot=switch-thumb]]:data-[state=checked]:translate-x-3.5";

/// A heading and the card under it. `detail` sits beside the title in the
/// muted tone ("2 servers"); `action` at the heading's far end.
export function SettingsSection({
  icon,
  title,
  detail,
  action,
  dim = false,
  children,
  className,
}: {
  icon?: ReactNode;
  title?: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  /// The heading of something switched off.
  dim?: boolean;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("flex flex-col gap-2", CARD_SWITCH, className)}>
      {(title || action) && (
        <h2
          className={cn(
            "flex min-h-[18px] items-center gap-2 px-0.5 text-ui leading-4 font-semibold text-foreground [&>svg]:size-4 [&>svg]:shrink-0",
            dim && "text-muted-foreground",
          )}
        >
          {icon}
          <span className="truncate">{title}</span>
          {detail && <span className="truncate font-normal text-muted-foreground">{detail}</span>}
          {action && <span className="ml-auto flex shrink-0 items-center gap-2 font-normal">{action}</span>}
        </h2>
      )}
      {children}
    </section>
  );
}

/// The filled card. Its first row draws no divider, wherever a wrapper puts
/// it, so rows must be the card's children (or each in a wrapper of its own).
export function SettingsCard({ children, className, ref, ...rest }: HTMLAttributes<HTMLDivElement> & { ref?: Ref<HTMLDivElement> }) {
  return (
    <div
      {...rest}
      ref={ref}
      className={cn(
        "flex flex-col rounded-xl bg-background dark:bg-(--veil-card) [&>:first-child_[data-divider]]:hidden",
        CARD_SWITCH,
        className,
      )}
    >
      {children}
    </div>
  );
}

/// One row of a card: a tile, a title with a line under it, and what the row
/// does at its end. Lines that need the row's width go in `below`.
export function CardRow({
  lead,
  icon,
  title,
  detail,
  dim = false,
  children,
  wrap = false,
  below,
  className,
  inert,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  /// Before the tile: a drag grip.
  lead?: ReactNode;
  icon?: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  /// Off, or not there: the title steps back.
  dim?: boolean;
  /// The row's controls, at its end.
  children?: ReactNode;
  /// Controls too wide to sit whole beside a large-text title: they wrap
  /// rather than squeeze the title to nothing.
  wrap?: boolean;
  /// Drawn under the row, indented to the title. A child may draw nothing,
  /// which `empty:` hides.
  below?: ReactNode;
  className?: string;
  /// Kept laid out but out of reach, under a field drawn over it.
  inert?: boolean;
}) {
  return (
    <div {...rest} className={cn("flex flex-col", className)} inert={inert}>
      {/* The divider starts at the title, past the tile, as the boards draw it. */}
      <div aria-hidden data-divider className={cn("h-px bg-hairline", lead ? "ml-[66px]" : icon ? "ml-[54px]" : "ml-3.5")} />
      <div className={cn("flex items-center gap-3 py-[13px] pr-3", lead ? "pl-2" : "pl-3.5")}>
        {lead ? (
          <span className="flex shrink-0 items-center gap-0.5">
            {lead}
            {icon}
          </span>
        ) : (
          icon
        )}
        <div className={cn("flex min-w-0 flex-1 flex-col gap-[3px]", wrap && "min-w-24")}>
          <div className={cn("flex min-w-0 items-center gap-1.5 text-ui leading-4 font-medium", dim && "text-muted-foreground")}>
            {typeof title === "string" ? <span className="truncate">{title}</span> : title}
          </div>
          {detail && <div className="flex min-w-0 flex-col items-start gap-1.5 text-ui leading-4 text-muted-foreground">{detail}</div>}
        </div>
        {children && <div className={cn("flex items-center gap-1", wrap ? "min-w-0" : "shrink-0")}>{children}</div>}
      </div>
      {below && (
        <div
          className={cn(
            "-mt-1.5 flex flex-col gap-2 pr-3 pb-3 text-xs text-muted-foreground empty:hidden",
            lead ? "pl-[66px]" : icon ? "pl-[54px]" : "pl-3.5",
          )}
        >
          {below}
        </div>
      )}
    </div>
  );
}

/// A card's last row that adds to it: a plus in the tile's column, then the
/// label, the whole row the button. `tip` on a `disabled` row says why, beside
/// the label; `aria-disabled` rather than `disabled`, so it can still show.
export function AddRow({
  label,
  onClick,
  disabled = false,
  tip,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tip?: string;
}) {
  const text = <span>{label}</span>;
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      aria-disabled={disabled || undefined}
      aria-description={tip}
      className={cn(
        "group/add flex w-full flex-col text-left outline-none last:rounded-b-xl focus-visible:ring-3 focus-visible:ring-ring/50",
        disabled ? "cursor-default" : "cursor-pointer hover:bg-(--veil-raised)",
      )}
    >
      <span aria-hidden data-divider className="ml-[54px] h-px self-stretch bg-hairline" />
      <span
        className={cn(
          "flex items-center gap-3 py-2.5 pr-3 pl-3.5 text-ui leading-4 text-muted-foreground",
          disabled ? "text-muted-foreground/60" : "group-hover/add:text-foreground",
        )}
      >
        <span className="flex size-7 shrink-0 items-center justify-center">
          <Plus className="size-4" />
        </span>
        {tip ? (
          <Tooltip>
            <TooltipTrigger asChild>{text}</TooltipTrigger>
            <TooltipContent side="right">{tip}</TooltipContent>
          </Tooltip>
        ) : (
          text
        )}
      </span>
    </button>
  );
}

/// A row's icon on its tile, with a connection's dot on its corner where it
/// has one. The filled glyphs cut their details out, so the tile shows through.
export function IconTile({
  children,
  status,
  dim = false,
}: {
  children: ReactNode;
  status?: ServerStatus | null;
  dim?: boolean;
}) {
  return (
    <span
      className={cn(
        "relative flex size-7 shrink-0 items-center justify-center rounded-md bg-card ring-1 ring-hairline dark:bg-veil-strong [&>svg]:size-4",
        dim ? "text-muted-foreground" : "text-foreground",
      )}
    >
      {children}
      {status && (
        <span
          aria-hidden
          className={cn(
            "absolute -right-[3px] -bottom-[3px] size-2.5 rounded-full ring-2 ring-background dark:ring-surface-raised",
            status === "connected" && "bg-accent-add",
            status === "connecting" && "bg-accent-command",
            status === "disconnected" && "bg-muted-foreground",
          )}
        />
      )}
    </span>
  );
}

/// A small chip beside a row's title: "This Mac".
export function TitleChip({ children }: { children: ReactNode }) {
  return (
    <span className="flex h-[18px] shrink-0 items-center rounded-[5px] bg-(--surface-selected) px-1.5 text-[11px] leading-[14px] font-medium text-muted-foreground">
      {children}
    </span>
  );
}

/// A row's icon button that is a switch: raised on a tile while on, bare
/// while off. Its name and state show on hover and reach screen readers.
export function RowToggle({ on, icon, label, onPress }: { on: boolean; icon: ReactNode; label: string; onPress: () => void }) {
  return (
    <RowIconButton label={label} tip={`${label} · ${on ? "On" : "Off"}`} pressed={on} onClick={onPress}>
      {icon}
    </RowIconButton>
  );
}

/// A row's 28px icon button, muted until hovered, with its name as a tooltip.
export function RowIconButton({
  label,
  tip = label,
  pressed,
  onClick,
  children,
}: {
  label: string;
  tip?: string;
  /// Set for a switch, which draws raised while on.
  pressed?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          aria-pressed={pressed}
          onClick={onClick}
          className={cn(
            "rounded-md [&_svg]:size-4",
            pressed
              ? "bg-card text-foreground ring-1 ring-hairline hover:bg-card dark:bg-veil-strong dark:hover:bg-veil-strong"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

/// A switch drawn as its icon alone, for a row with no room for a label:
/// filled while on, outlined while off, its name in a tooltip. Vault's Auto
/// and the secret card's Save to Vault and Auto.
export function IconSwitch({
  on,
  icon,
  tip,
  onPress,
  disabled = false,
  size = "icon",
  label = tip,
}: {
  on: boolean;
  icon: ReactNode;
  tip: string;
  /// What a screen reader hears, where the tip alone would not say which row.
  label?: string;
  onPress: () => void;
  disabled?: boolean;
  size?: "icon" | "icon-sm";
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant={on ? "default" : "outline"}
          size={size}
          aria-pressed={on}
          aria-label={label}
          disabled={disabled}
          onClick={onPress}
          className={cn("shrink-0 rounded-md [&_svg]:size-4", !on && "text-muted-foreground")}
        >
          {icon}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{tip}</TooltipContent>
    </Tooltip>
  );
}

/// The lines under a page: what is worth knowing about all of it.
export function Notes({ children }: { children: ReactNode }) {
  return <div className="flex flex-col items-start gap-1.5 px-0.5 pt-1 text-xs leading-[17px] text-muted-foreground">{children}</div>;
}

export function Note({ children }: { children: ReactNode }) {
  return <p>{children}</p>;
}

/// Track and thumb, the way a segmented control reads everywhere: the selected
/// one is a raised card sitting *in* a recessed rail, so the group says "one of
/// these" before any label is read. Shared so every pick on this page has one
/// radius and one rail.
export function SegmentedRadio<T extends string>({
  options,
  value,
  onPick,
  labelledBy,
}: {
  options: readonly { id: T; label: string }[];
  value: T;
  onPick: (next: T) => void;
  labelledBy: string;
}) {
  const index = options.findIndex((o) => o.id === value);
  const { refs, onKeyDown } = useRovingGroup(options.length, index, (next) =>
    onPick(options[next].id),
  );

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
      className="inline-flex w-fit gap-0.5 rounded-md bg-(--fill-soft,var(--muted)) p-0.5"
    >
      {options.map(({ id, label }, i) => (
        <button
          key={id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={value === id}
          tabIndex={value === id ? 0 : -1}
          onClick={() => onPick(id)}
          className={cn(
            "flex h-6 cursor-pointer items-center rounded-sm px-2.5 text-ui leading-4 transition-colors",
            "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            value === id
              ? "bg-card font-medium text-foreground ring-1 ring-hairline dark:bg-veil-strong"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
