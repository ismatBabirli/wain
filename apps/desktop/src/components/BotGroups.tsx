import { ChevronRight, Plus } from "lucide-react";
import { useReducer, useState } from "react";

import Orb from "@/components/Orb";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { groupKey, groupNameProblem } from "@/lib/bots";
import { cn } from "@/lib/utils";

/// What a collapsed group's header says it hides (#183): each mark on its own,
/// both where both apply, and working beside them.
export type RollUp = { asking: boolean; unread: boolean; working: boolean };

/// A group, as the New bot picker draws it: the corners of a frame around one.
export function GroupIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={className}>
      <path d="M4 9V5a1 1 0 0 1 1-1h4m6 0h4a1 1 0 0 1 1 1v4m0 6v4a1 1 0 0 1-1 1h-4m-6 0H5a1 1 0 0 1-1-1v-4M9 9h6v6H9z" />
    </svg>
  );
}

/// The session row's left-edge marks, side by side: yellow while something
/// waits on the reader, green for replies unread. The slot is always 8px.
function Ticks({ asking, unread, className }: { asking: boolean; unread: boolean; className?: string }) {
  return (
    <span className={cn("flex w-2 shrink-0 items-center gap-0.5", className)}>
      {asking && <span className="h-1.5 w-0.5 shrink-0 rounded-[1px] bg-accent-command" />}
      {unread && <span className="h-1.5 w-0.5 shrink-0 rounded-[1px] bg-accent-add" />}
    </span>
  );
}

/// The roll-up in words, for the header's tooltip and its label.
function RollUpTip({ asking, unread }: { asking: boolean; unread: boolean }) {
  return (
    <span className="flex items-center gap-2">
      {asking && <span className="flex items-center gap-1.5"><span className="h-1.5 w-0.5 rounded-[1px] bg-accent-command" />Needs you</span>}
      {unread && <span className="flex items-center gap-1.5"><span className="h-1.5 w-0.5 rounded-[1px] bg-accent-add" />Unread</span>}
    </span>
  );
}

const rollUpLabel = ({ asking, unread }: RollUp) =>
  [asking && "needs you", unread && "unread"].filter(Boolean).join(", ");

/// A bot group's header in the full sidebar: `HeadingRow`'s type, a click to
/// collapse or open, the chevron and the plus under the cursor, and, while
/// collapsed, the roll-up of what it hides. Right-click renames, collapses or
/// ungroups it.
export function BotGroupHeader({
  name,
  groups,
  collapsed,
  rollUp,
  onToggle,
  onNew,
  onRename,
  onUngroup,
  onDragStart,
}: {
  name: string;
  /// Every group's name, so a rename onto another is refused.
  groups: readonly string[];
  collapsed: boolean;
  rollUp: RollUp;
  /// The press that, past the drag's dead zone, carries the whole group.
  onDragStart?: (e: React.PointerEvent<HTMLElement>) => void;
  onToggle: () => void;
  onNew?: () => void;
  onRename: (name: string) => void;
  onUngroup: () => void;
}) {
  // Radix's context menu takes no `open`, so a rename closes it by remounting.
  const [menuKey, closeMenu] = useReducer((n: number) => n + 1, 0);
  const [renaming, setRenaming] = useState(false);
  const marks = collapsed && (rollUp.asking || rollUp.unread);
  const label = marks ? `${name}, ${rollUpLabel(rollUp)}` : name;

  return (
    <ContextMenu key={menuKey} onOpenChange={(open) => !open && setRenaming(false)}>
      <Tooltip open={marks ? undefined : false} delayDuration={300}>
        <ContextMenuTrigger asChild>
          <div className="group/heading flex h-6 shrink-0 items-center rounded-md pr-0.5 text-ui text-muted-foreground/70">
            <TooltipTrigger asChild>
              {/* A press on the name drags the group, a click folds it. The
                  drag holds the pointer on what was pressed, and a click
                  only reaches that, so the press is the button's own. */}
              <button
                type="button"
                onPointerDown={onDragStart}
                onClick={onToggle}
                aria-expanded={!collapsed}
                aria-label={label}
                // Hover stops short of `--foreground`, as `HeadingRow`'s does.
                className="flex min-w-0 flex-1 cursor-pointer touch-none items-center gap-1 self-stretch rounded-md text-left transition-colors duration-150 hover:text-foreground/75 focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
              >
                <Ticks asking={collapsed && rollUp.asking} unread={collapsed && rollUp.unread} className="-mr-1" />
                <span className="truncate">{name}</span>
                <ChevronRight
                  className={cn(
                    "size-3 shrink-0 transition-[opacity,rotate] duration-150",
                    !collapsed && "rotate-90 opacity-0 group-hover/heading:opacity-100",
                  )}
                />
              </button>
            </TooltipTrigger>
            <span className="relative flex shrink-0 items-center">
              {onNew && (
                <button
                  type="button"
                  onClick={onNew}
                  aria-label={`New bot in ${name}`}
                  className="flex h-6 cursor-pointer items-center pl-1 opacity-0 transition-[opacity,color] duration-150 group-hover/heading:opacity-100 hover:text-foreground/75 focus-visible:opacity-100 focus-visible:outline-none"
                >
                  <Plus className="size-3.5" />
                </button>
              )}
              {collapsed && rollUp.working && (
                <span className="pointer-events-none absolute right-0 flex transition-opacity duration-150 group-hover/heading:opacity-0">
                  <Orb state="working" label="Working" />
                </span>
              )}
            </span>
          </div>
        </ContextMenuTrigger>
        <TooltipContent side="right">
          <RollUpTip asking={rollUp.asking} unread={rollUp.unread} />
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent className="w-42">
        {renaming ? (
          <GroupNameForm
            groups={groups}
            initial={name}
            own={groupKey(name)}
            onSubmit={(next) => {
              closeMenu();
              if (next !== name) onRename(next);
            }}
          />
        ) : (
          <>
            <ContextMenuItem
              className="text-ui"
              onSelect={(e) => {
                e.preventDefault();
                setRenaming(true);
              }}
            >
              Rename group…
            </ContextMenuItem>
            <ContextMenuItem className="text-ui" onSelect={onToggle}>
              {collapsed ? "Expand" : "Collapse"}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem className="text-ui" onSelect={onUngroup}>
              Ungroup
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/// A collapsed group on the rail: one tile, its initial knocked out of the
/// selected fill, the roll-up's marks at its left edge. A click opens it.
export function BotGroupTile({ name, rollUp, onOpen }: { name: string; rollUp: RollUp; onOpen: () => void }) {
  return (
    <Tooltip>
      <div className="flex h-9 shrink-0 items-center justify-center">
        <TooltipTrigger asChild>
          <button
            type="button"
            onClick={onOpen}
            aria-label={rollUp.asking || rollUp.unread ? `${name}, ${rollUpLabel(rollUp)}` : name}
            className="relative flex size-8 cursor-pointer items-center justify-center rounded-[4px] bg-sidebar-accent text-ui font-semibold text-sidebar-foreground transition-colors hover:bg-sidebar-accent/70 focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none"
          >
            {name.match(/[\p{L}\p{N}]/u)?.[0]?.toUpperCase() ?? "?"}
            <Ticks asking={rollUp.asking} unread={rollUp.unread} className="absolute left-0.5" />
          </button>
        </TooltipTrigger>
      </div>
      <TooltipContent side="right" className="flex items-center gap-2">
        {name}
        {(rollUp.asking || rollUp.unread) && <RollUpTip asking={rollUp.asking} unread={rollUp.unread} />}
      </TooltipContent>
    </Tooltip>
  );
}

/// New group… and Rename group…: a name typed in place of the menu's items.
/// Enter takes it; a blank name or another group's is refused with why.
function GroupNameForm({
  groups,
  initial = "",
  own = null,
  onSubmit,
}: {
  groups: readonly string[];
  initial?: string;
  /// The group being renamed, which may keep its own name in another case.
  own?: string | null;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      className="flex w-40 flex-col gap-1 p-1"
      onSubmit={(e) => {
        e.preventDefault();
        const why = groupNameProblem(name, groups, own);
        if (why) setProblem(why);
        else onSubmit(name.trim());
      }}
    >
      <Input
        autoFocus
        value={name}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setName(e.target.value);
          setProblem(null);
        }}
        // The menu's own keys — typeahead, arrows, ←
        // closing a submenu — would take the caret's. Escape still closes it.
        onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}
        placeholder="Group name"
        aria-label="Group name"
        aria-invalid={!!problem}
        className="h-8 px-2.5 text-ui md:text-ui"
      />
      {problem && <p className="px-1 text-xs text-destructive">{problem}</p>}
    </form>
  );
}

/// The menus' group rows: a dot on the one the bot is in, an empty slot on
/// the rest, so every name starts at one edge.
function Pick({ on, children }: { on: boolean; children: React.ReactNode }) {
  return (
    <>
      <span className="flex w-3.5 shrink-0 justify-center">
        {on && <span className="size-1.5 rounded-full bg-current" />}
      </span>
      <span className="truncate">{children}</span>
    </>
  );
}

const ITEM = "h-7 gap-2 px-2 text-ui";

/// A bot row's Move to group ▸: each group, New group…, and Remove from group
/// while it is in one. `blocked` is why its server cannot, drawn in the
/// submenu in place of the groups. `onDone` closes the row's menu.
export function MoveToGroup({
  group,
  groups,
  blocked,
  onMove,
  onDone,
}: {
  group: string | null | undefined;
  groups: readonly string[];
  blocked: string | null;
  onMove: (group: string | null) => void;
  onDone: () => void;
}) {
  const [naming, setNaming] = useState(false);
  const own = groupKey(group);

  if (blocked) {
    // The reason opens where the groups would, on hover. A tooltip on a menu
    // item closed itself as the item took focus.
    return (
      <ContextMenuSub>
        <ContextMenuSubTrigger className="text-ui text-muted-foreground">Move to group</ContextMenuSubTrigger>
        <ContextMenuSubContent>
          <p className="px-2 py-1.5 text-ui text-muted-foreground">{blocked}</p>
        </ContextMenuSubContent>
      </ContextMenuSub>
    );
  }

  return (
    <ContextMenuSub onOpenChange={(open) => !open && setNaming(false)}>
      <ContextMenuSubTrigger className="text-ui">Move to group</ContextMenuSubTrigger>
      <ContextMenuSubContent className="w-42">
        {naming ? (
          <GroupNameForm
            groups={groups}
            onSubmit={(name) => {
              onDone();
              onMove(name);
            }}
          />
        ) : (
          <>
            {groups.map((g) => (
              <ContextMenuItem key={g} className={ITEM} onSelect={() => groupKey(g) !== own && onMove(g)}>
                <Pick on={groupKey(g) === own}>{g}</Pick>
              </ContextMenuItem>
            ))}
            {groups.length > 0 && <ContextMenuSeparator />}
            <ContextMenuItem
              className={ITEM}
              onSelect={(e) => {
                e.preventDefault();
                setNaming(true);
              }}
            >
              New group…
            </ContextMenuItem>
            {own && (
              <ContextMenuItem className={ITEM} onSelect={() => onMove(null)}>
                Remove from group
              </ContextMenuItem>
            )}
          </>
        )}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

/// New bot's and Edit bot's group pick, beside the server picker: No group,
/// each group, and New group…, which names one in place. Picks only: the
/// dialog writes it with the bot. `blocked` is why the server cannot.
export function GroupPicker({
  value,
  groups,
  blocked,
  disabled,
  onChange,
}: {
  value: string | null;
  groups: readonly string[];
  blocked: string | null;
  disabled: boolean;
  onChange: (group: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  // A group named here and not yet made is listed with the rest.
  const listed = value && !groups.some((g) => groupKey(g) === groupKey(value)) ? [...groups, value] : groups;
  const trigger = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={disabled}
      aria-disabled={!!blocked || undefined}
      aria-label="Group"
      className={cn(
        "max-w-40 gap-1.5 px-1.5 text-ui text-muted-foreground data-[state=open]:ring-1 data-[state=open]:ring-ring data-[state=open]:ring-inset",
        blocked && "opacity-50 hover:bg-transparent",
      )}
    >
      <GroupIcon className="size-3.5 shrink-0" />
      <span className="truncate">{value ?? "No group"}</span>
    </Button>
  );

  if (blocked) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
        <TooltipContent>{blocked}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setNaming(false);
      }}
    >
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-42">
        {naming ? (
          <GroupNameForm
            groups={listed}
            onSubmit={(name) => {
              onChange(name);
              setOpen(false);
              setNaming(false);
            }}
          />
        ) : (
          <>
            {[null, ...listed].map((g) => (
              <DropdownMenuItem key={g ?? ""} className={ITEM} onSelect={() => onChange(g)}>
                <Pick on={groupKey(g) === groupKey(value)}>{g ?? "No group"}</Pick>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className={ITEM}
              onSelect={(e) => {
                e.preventDefault();
                setNaming(true);
              }}
            >
              New group…
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
