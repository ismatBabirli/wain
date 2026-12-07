// Window bubbling runs after dialogs, menus and the composer's document handler.
const handlers: Partial<Record<"transient" | "fallback", () => boolean>> = {};

/// Registers a transient surface or the app's last answer to an unclaimed Escape.
export function onUnhandledEscape(fn: () => boolean, priority: "transient" | "fallback" = "fallback"): () => void {
  handlers[priority] = fn;
  return () => {
    if (handlers[priority] === fn) delete handlers[priority];
  };
}

/// Whether a key left unhandled would reach AppKit as `cancelOperation:`,
/// which takes a fullscreen window back to windowed. ⌘. is bound to it
/// alongside Escape, and does nothing in the app yet.
export function cancelsWindow(e: KeyboardEvent): boolean {
  return e.key === "Escape" || (e.metaKey && e.key === ".");
}

/// Runs the fallback for an Escape nobody handled. Returns whether it acted.
export function runUnhandledEscape(e: KeyboardEvent): boolean {
  if (e.key !== "Escape" || e.defaultPrevented) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  return handlers.transient?.() || handlers.fallback?.() || false;
}
