import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/// The node a tab hangs a control on when that control belongs beside the
/// page's title rather than inside its scrolling body. Rendered by
/// `SettingsTabs`, which owns where it sits.
export const SettingsHeaderSlot = createContext<HTMLElement | null>(null);

/// Draws its children up in the page's heading row.
///
/// A portal rather than a prop on `SettingsTabs`, because the state behind such
/// a control lives in the tab's own component — Accounts' Refresh is its hook's
/// `refresh` and `busy` — and lifting that to the page would spawn four child
/// processes on every settings open whichever tab the reader wanted. The
/// page switches bodies rather than hiding them, so a tab off screen is
/// unmounted and its action leaves the heading with it.
export default function SettingsHeaderAction({ children }: { children: ReactNode }) {
  const slot = useContext(SettingsHeaderSlot);
  return slot ? createPortal(children, slot) : null;
}

/// A page inside a tab — Cloud's project setup — standing in for the tab's own
/// heading: its title, and a way back to the tab, drawn above it.
export type SettingsHeading = { title: string; back: { label: string; onBack: () => void } };

/// What a tab sets its heading through. Rendered by `SettingsTabs`.
export const SettingsHeadingSlot = createContext<(heading: SettingsHeading | null) => void>(() => {});

/// Puts `heading` in place of the tab's own while the caller is mounted.
export function useSettingsHeading(heading: SettingsHeading | null) {
  const set = useContext(SettingsHeadingSlot);
  const back = useRef(heading?.back.onBack);
  back.current = heading?.back.onBack;
  const title = heading?.title;
  const label = heading?.back.label;
  useEffect(() => {
    if (title === undefined || label === undefined) return;
    set({ title, back: { label, onBack: () => back.current?.() } });
    return () => set(null);
  }, [set, title, label]);
}
