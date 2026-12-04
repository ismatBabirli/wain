import type { ChatMode, ChatSetting } from "@/types/events";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const NAMES: Record<ChatMode, string> = {
  everything: "Everything",
  muted: "Muted",
  mutedCompletely: "Muted completely",
};

/// A chat's setting in a few words: "Muted", "Muted until 15:40".
export function modeLabel(setting: Pick<ChatSetting, "mode" | "until">): string {
  const name = NAMES[setting.mode];
  return setting.until ? `${name} until ${clock(setting.until)}` : name;
}

/// What hovering the bell says (#224, B1): the state and since when, what it
/// lets through, who set it, and that any bot can change it.
export function markWords(setting: ChatSetting): { title: string; body: string } {
  const timed = !!setting.until;
  const title = timed ? modeLabel(setting) : `${NAMES[setting.mode]} since ${day(setting.since)}`;
  const what = {
    everything: "Every reply and every message here notifies you.",
    muted: "Questions and approvals still come through.",
    mutedCompletely: "Nothing notifies you, not even questions and approvals.",
  }[setting.mode];
  const who = setting.by ? ` You asked ${setting.by}${timed ? ` at ${clock(setting.since)}` : ""}.` : "";
  return { title, body: `${what}${who} Ask any bot to change it.` };
}

/// The chat line a bot's change leaves (#224, C1): "Muted Designer".
export function setLine(mode: ChatMode | null | undefined, name: string, until?: string | null): string {
  if (!mode) return `Back to your settings for ${name}`;
  const verb = { everything: "Everything from", muted: "Muted", mutedCompletely: "Muted completely" }[mode];
  return `${verb} ${name}${until ? ` until ${clock(until)}` : ""}`;
}
