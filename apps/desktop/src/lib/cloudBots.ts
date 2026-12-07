import { useSyncExternalStore } from "react";

import { refreshBots, requireBotSpaces } from "@/lib/bots";
import { channel } from "@/lib/channel";
import { type CloudOrgState, type CloudState } from "@/lib/cloud";
import { DEVICE } from "@/lib/platform";
import { remoteServers, serverConnected, subscribeServers } from "@/lib/servers";
import { invoke, LOCAL, type ServerId } from "@/lib/transport";
import type { ApprovalPolicy, Bot, BotAvatar, CloudBotLine, Effort, Harness, ModelId, SessionIndexItem } from "@/types/events";

/// A bot on its own Wain Cloud machine (#258): which orgs may pay for one,
/// the start's three steps while its chat waits, and the one line its
/// machine's listing carries. The server makes the machine
/// (`start_cloud_bot`); the bot is then made on it over the app's own
/// connection, as on any server.

// ── who pays, and how big ─────────────────────────────────────────────────────

/// Why an org can't pay for a bot on Cloud, in the picker's words, or null
/// where it can.
export function botRefusal(org: CloudOrgState): string | null {
  if (!org.bots) return "Bots on Cloud need Plus or Pro";
  return org.refused?.message ?? null;
}

/// Whether the Cloud choice is drawn for a bot at all: signed in, on a site
/// with bots on Cloud, holding at least one org. Nothing shows otherwise.
export function botCloudShown(state: CloudState | null): state is CloudState {
  return !!state?.signedIn && state.sizes.length > 0 && state.orgs.some((o) => o.bots !== undefined);
}

/// The org a new bot on Cloud bills by default: the first that can pay.
export const botPayer = (state: CloudState): CloudOrgState | null => state.orgs.find((o) => !botRefusal(o)) ?? null;

/// The size a bot on Cloud starts at: the org's size for bots, where its plan
/// takes it, else the default.
export function botStartSize(state: CloudState, org: CloudOrgState): string {
  const size = org.botSize ?? state.defaultSize ?? state.sizes[0]?.id ?? "4cpu-8gb";
  return org.blocked[size] ? (state.defaultSize ?? size) : size;
}

/// Cloud picked in New bot or the template gallery.
export type BotCloudPick = { org: CloudOrgState; size: string };

// ── the start ─────────────────────────────────────────────────────────────────

export type BotStartStep = "machine" | "copy" | "agent";
const ORDER: BotStartStep[] = ["machine", "copy", "agent"];

/// One bot on Cloud being made, drawn as its sidebar row and its chat until
/// its chat is real: the steps so far, what failed, and the first message the
/// reader sent meanwhile, which goes once the agent starts.
export type BotStart = {
  key: string;
  name: string;
  avatar: BotAvatar | null;
  /// Its agent, for "Starting Claude Code".
  harness: Harness;
  step: BotStartStep;
  /// When each step began, ms since the epoch.
  began: Partial<Record<BotStartStep, number>>;
  /// When each finished step ended.
  ended: Partial<Record<BotStartStep, number>>;
  error: string | null;
  held: string | null;
  startedAt: number;
};

let starts: BotStart[] = [];
const changed = channel<void>();

const update = (key: string, change: (s: BotStart) => BotStart) => {
  starts = starts.map((s) => (s.key === key ? change(s) : s));
  changed.emit();
};

export function beginBotStart(start: Pick<BotStart, "key" | "name" | "avatar" | "harness">, now = Date.now()): void {
  // A retry keeps what the reader sent meanwhile, and its place in the list.
  const was = starts.find((s) => s.key === start.key);
  const next: BotStart = { ...start, step: "machine", began: { machine: now }, ended: {}, error: null, held: was?.held ?? null, startedAt: was?.startedAt ?? now };
  starts = was ? starts.map((s) => (s === was ? next : s)) : [...starts, next];
  changed.emit();
}

/// Moves the start on to `step`, closing every step before it.
export function setBotStep(key: string, step: BotStartStep, now = Date.now()): void {
  update(key, (s) => {
    const ended = { ...s.ended };
    for (const before of ORDER.slice(0, ORDER.indexOf(step))) ended[before] ??= now;
    return { ...s, step, ended, began: { ...s.began, [step]: s.began[step] ?? now }, error: null };
  });
}

export const failBotStart = (key: string, error: string): void => update(key, (s) => ({ ...s, error }));

/// The agent picked in the start's toolbar, for its "Starting …" lines.
export const setBotStartHarness = (key: string, harness: Harness): void =>
  update(key, (s) => (s.harness === harness ? s : { ...s, harness }));

/// The start as it stands, for a retry.
export const botStart = (key: string): BotStart | undefined => starts.find((s) => s.key === key);

/// The first message, sent once the bot's chat is real. A second one before
/// then is added to it, so nothing typed is lost.
export const holdBotMessage = (key: string, text: string): void =>
  update(key, (s) => ({ ...s, held: s.held ? `${s.held}\n\n${text}` : text }));

export function endBotStart(key: string): BotStart | undefined {
  const start = starts.find((s) => s.key === key);
  starts = starts.filter((s) => s.key !== key);
  changed.emit();
  return start;
}

const subscribe = (listener: () => void) => changed.subscribe(listener);
const read = () => starts;

export function useBotStarts(): BotStart[] {
  return useSyncExternalStore(subscribe, read, read);
}

/// Waits for `server` to be connected, as the app's connection list says.
function connected(server: ServerId, within: number): Promise<void> {
  if (serverConnected(server)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject("Its Cloud machine started but never answered.");
    }, within);
    const off = subscribeServers(() => {
      if (!serverConnected(server)) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

/// What a blank bot's first chat runs on: New bot's agent, model and stance.
export type BotAgent = {
  harness: Harness;
  model: ModelId;
  effort: Effort | null;
  fast: boolean;
  permissionMode: ApprovalPolicy;
};

/// What a bot on Cloud is made from: a blank bot by name and face, whose
/// chat starts on `agent`, or one from a template, named and faced after it,
/// whose agent starts on its first message as any template bot's does.
export type CloudBotAsk = {
  key: string;
  name: string;
  avatar: BotAvatar | null;
  pick: BotCloudPick;
  harness: Harness;
  agent?: BotAgent;
  /// A template bot's picks, made in its start's toolbar. Its chat starts
  /// with the reader's first message, on these.
  first?: BotAgent;
  template?: string;
  space?: string | null;
};

/// The whole start: its machine made and saved on This Mac's server, the bot
/// made there, then for a blank bot its chat started on `ask.agent`. A
/// template bot's chat starts with its first message, so it answers no chat.
/// A failure deletes the machine, which a retry makes again, and stays on
/// the start, drawn with Retry.
export async function startCloudBot(ask: CloudBotAsk): Promise<{ bot: Bot; chat: SessionIndexItem | null }> {
  let server: ServerId | null = null;
  try {
    ({ server } = await invoke<{ server: string; name: string }>(
      "start_cloud_bot",
      { name: ask.name, avatar: ask.avatar, org: ask.pick.org.id, size: ask.pick.size, device: DEVICE },
      LOCAL,
    ));
    setBotStep(ask.key, "copy");
    // Saved by This Mac's server, then read back by the app, which connects.
    await connected(server, 120_000);
    await requireBotSpaces(server, ask.space);
    const bot = ask.template
      ? await invoke<Bot>("create_template_bot", { template: ask.template, device: DEVICE, space: ask.space ?? null }, server)
      : await invoke<Bot>("create_bot", { name: ask.name, avatar: ask.avatar, space: ask.space ?? null }, server);
    await refreshBots(server);
    setBotStep(ask.key, "agent");
    const chat = ask.agent ? await invoke<SessionIndexItem>("start_bot", { id: bot.id, ...ask.agent }, server) : null;
    return { bot, chat };
  } catch (e) {
    if (server) await invoke("drop_cloud_bot", { server }, LOCAL).catch(() => {});
    failBotStart(ask.key, String(e));
    throw e;
  }
}

// ── its machine ───────────────────────────────────────────────────────────────

/// The line a bot's Cloud machine's listing carries, or null.
export function cloudBotLine(server: ServerId): CloudBotLine | null {
  return remoteServers().find((s) => s.id === server && s.cloudBot)?.cloudMachine?.bot?.line ?? null;
}

/// When a bot's Cloud machine was deleted, for the time over its last line.
export function cloudBotDeletedAt(server: ServerId): string | null {
  return remoteServers().find((s) => s.id === server && s.cloudBot)?.cloudMachine?.deletedAt ?? null;
}

/// Which of Wain Cloud's lines a chat notice is, by the site's own words, for
/// its mark: its machine posts them into the bot's chat as it is told them.
/// Null for any other notice, which draws plain.
export function cloudLineKind(text: string): string | null {
  if (text.startsWith("Skipped: ")) return "skipped";
  if (text === "Waiting for a free Cloud machine") return "waiting";
  if (/Cloud machine will be deleted on /.test(text)) return "deletes";
  if (/Cloud machine was deleted on /.test(text)) return "deleted";
  if (/Bots on Cloud need Plus or Pro\.$| is out of Cloud time\.$|^This bot's disk is full/.test(text)) return "info";
  return null;
}

/// The sidebar's shorter take: a deleted machine's line up to its reason.
export const lineGlimpse = (line: CloudBotLine): string => (line.kind === "deleted" ? line.text.split(": ")[0] : line.text);

/// The bot's Cloud machine as Edit bot and Settings draw it: its org, size and
/// phase, as of its last listing.
export function cloudBotMachine(server: ServerId) {
  return remoteServers().find((s) => s.id === server && s.cloudBot)?.cloudMachine ?? null;
}

/// Settings asking the app to open a bot on Cloud's chat, or to ask about
/// deleting it, by the server its machine is. The app holds both.
export const botAsks = channel<{ server: ServerId; delete?: boolean }>();

/// A bot's local server row, by its Cloud machine's id.
export const serverOfCloudBot = (machine: string): ServerId | null =>
  remoteServers().find((s) => s.cloudBot && s.cloudMachine?.id === machine)?.id ?? null;

/// One bot on Settings → Cloud's Bots card, as `cloud_org_bots` answers.
export type OrgBot = {
  id: string;
  name: string;
  avatar: BotAvatar | null;
  size: string;
  phase: string;
  pausedFor: string | null;
  line: CloudBotLine | null;
  seconds: number;
  cents: number;
  mine: boolean;
};
export type OrgBots = { defaultSize: string; manage: boolean; since?: string; bots: OrgBot[] };

/// A Bots card row's state line: "Awake · 4 vCPU · 8 GB", or none for a
/// machine already deleted.
export function botPhase(bot: Pick<OrgBot, "phase" | "line">): string | null {
  if (bot.phase === "deleted" || bot.line?.kind === "deleted") return null;
  return bot.phase.charAt(0).toUpperCase() + bot.phase.slice(1);
}

/// Restarts a bot's machine at `size`. A busy bot answers `{busy}` with the
/// site's line, and nothing changes until it is asked again with `restart`.
export const resizeCloudBot = (id: string, size: string, restart = false) =>
  invoke<{ busy?: string }>("resize_cloud_bot", { id, size, restart }, LOCAL);
