import { HAS_DICTATION, HAS_ISLAND } from "@/lib/platform";

/// Every Settings tab, in sidebar order. Its own module so `App`, which loads
/// the Settings page lazily, can name a tab without pulling the page in.
export const ALL_SETTINGS_TABS = [
  "servers",
  "storage",
  "cloud",
  "accounts",
  "secrets",
  "transcription",
  "appearance",
  "spaces",
  "integrations",
  "shortcuts",
  "notifications",
  "island",
  "composer",
  "terminal",
  "breaks",
  "privacy",
  "changelog",
  "about",
] as const;

export type SettingsTab = (typeof ALL_SETTINGS_TABS)[number];

/// Wain Island runs on a Mac, Linux and Windows, so elsewhere its tab would be
/// a page of controls for nothing.
export const SETTINGS_TABS: readonly SettingsTab[] = ALL_SETTINGS_TABS.filter(
  (t) => (HAS_ISLAND || t !== "island") && (HAS_DICTATION || t !== "transcription"),
);

/// A tab this platform's Settings shows, read off a string from outside.
export function isSettingsTab(id: string): id is SettingsTab {
  return (SETTINGS_TABS as readonly string[]).includes(id);
}

/// The tabs Settings lists: Cloud only where Wain Cloud is open to the
/// signed-in account (#254), since anyone else's page would be a dead end.
export function listedSettingsTabs(cloud: boolean): readonly SettingsTab[] {
  return cloud ? SETTINGS_TABS : SETTINGS_TABS.filter((t) => t !== "cloud");
}

/// The tab drawn for `want`: itself where listed, else the first tab, so a
/// route in to Cloud for an account without the tab lands somewhere real.
export function shownSettingsTab(want: SettingsTab, tabs: readonly SettingsTab[]): SettingsTab {
  return tabs.includes(want) ? want : tabs[0];
}
