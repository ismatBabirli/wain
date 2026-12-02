import * as React from "react"

import { useShortcutHints } from "@/hooks/useShortcuts"
import { cn } from "@/lib/utils"

/// True inside a place whose keycaps are hints the reader turned off.
const HintsHidden = React.createContext(false)

/// Marks a place whose keycaps are hints: tooltips, menu items, the sidebar's
/// nav. With hints off every `Kbd` inside draws nothing; keycaps anywhere else
/// — the Shortcuts list, the composer, dialogs — never look at the switch.
function HintSurface({ children }: { children: React.ReactNode }) {
  return <HintsHidden.Provider value={!useShortcutHints()}>{children}</HintsHidden.Provider>
}

/// A block that is only a hint, its words included, dropped whole with hints
/// off. `fallback` stands in for it, such as a trigger without its tooltip.
function HintBlock({
  children,
  fallback = null,
}: {
  children: React.ReactNode
  fallback?: React.ReactNode
}) {
  return useShortcutHints() ? children : fallback
}

function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  if (React.useContext(HintsHidden)) return null
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        // The tooltip is no longer an inverted chip, so keycaps inside it use the
        // same muted fill they do anywhere else rather than a translucent white.
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted px-1 font-sans text-xs font-medium text-muted-foreground select-none [&_svg:not([class*='size-'])]:size-3",
        className
      )}
      {...props}
    />
  )
}

function KbdGroup({ className, ...props }: React.ComponentProps<"div">) {
  if (React.useContext(HintsHidden)) return null
  return (
    <kbd
      data-slot="kbd-group"
      className={cn("inline-flex items-center gap-1", className)}
      {...props}
    />
  )
}

export { HintBlock, HintSurface, Kbd, KbdGroup }
