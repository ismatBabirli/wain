import { splitPath } from "@/lib/changes";

/// The file each session's Changes tab shows, keyed by session (#248). A
/// session has one Changes tab at most: a file picked in the side panel's list
/// replaces the one before it rather than opening a second tab.
export type ChangesTabs = Readonly<Record<string, string>>;

/// Shows `path` in the session's Changes tab, opening the tab where none is.
/// The same object back when it already shows that file, so nothing re-renders.
export function showInChangesTab(tabs: ChangesTabs, sessionId: string, path: string): ChangesTabs {
  return tabs[sessionId] === path ? tabs : { ...tabs, [sessionId]: path };
}

export function closeChangesTab(tabs: ChangesTabs, sessionId: string): ChangesTabs {
  if (!(sessionId in tabs)) return tabs;
  const { [sessionId]: _, ...rest } = tabs;
  return rest;
}

/// "Changes · session.ts": the file's name alone, since its folder is in the
/// diff's own header.
export function changesTabLabel(path: string): string {
  return `Changes · ${splitPath(path).name}`;
}
