import { useSyncExternalStore } from "react";

import { localServer, remoteServers, serverName, subscribeServers } from "@/lib/servers";
import { invoke, listen, LOCAL, serverOfPath, serverOfSession, type ServerId } from "@/lib/transport";
import type { Bot, BotPreview, SessionIndexItem } from "@/types/events";

/// Every server's bots, held once for the app, in the reader's order: by each
/// bot's `order`, then This Mac's unplaced ones, then each remote's in the
/// server list's order. A remote's paths come back qualified, so a bot's
/// server is `serverOfPath(bot.path)`.
let bots: Bot[] = [];
const byServer = new Map<ServerId, Bot[]>();
const answered = new Set<ServerId>();
const listeners = new Set<() => void>();
let watching = false;
const spacesByServer = new Map<ServerId, string[]>();
let spaceNames: string[] = [];


/// The flat list again, from each shown server's last answer. A remote that is
/// on but unreachable keeps its bots, drawn offline; one turned off or removed
/// takes them with it, as it does its projects.
function rebuild() {
  const next = inOrder([
    ...(byServer.get(LOCAL) ?? []),
    ...remoteServers().flatMap((s) => (s.on ? (byServer.get(s.id) ?? []) : [])),
  ]);
  const names = [...new Set([
    ...(spacesByServer.get(LOCAL) ?? []),
    ...remoteServers().flatMap((s) => s.on ? spacesByServer.get(s.id) ?? [] : []),
    ...next.flatMap(({ space }) => space ? [space] : []),
  ])];
  const spacesChanged = names.length !== spaceNames.length || names.some((name, i) => name !== spaceNames[i]);
  if (spacesChanged) spaceNames = names;
  if (!spacesChanged && next.length === bots.length && next.every((b, i) => b === bots[i])) return;
  bots = next;
  listeners.forEach((l) => l());
}

/// Placed bots by their `order`, then the rest as listed. The sort is stable,
/// so a tie or a new bot keeps the server order it came in.
export function inOrder(list: readonly Bot[]): Bot[] {
  const at = (b: Bot) => b.order ?? Number.MAX_SAFE_INTEGER;
  return [...list].sort((a, b) => at(a) - at(b));
}

/// All Spaces includes unassigned bots. A selected space needs an exact match.
export function botInSpace(bot: Bot, space: string | null): boolean {
  return space === null || bot.space === space;
}

export const botSpacesOn = (server: ServerId): boolean =>
  server === LOCAL ? localServer()?.botSpaces !== false : remoteServers().some((s) => s.id === server && s.botSpaces);

/// Confirms a selected assignment survives creation on the current server.
export async function requireBotSpaces(server: ServerId, space: string | null | undefined): Promise<void> {
  if (!space) return;
  if (!botSpacesOn(server)) throw new Error(`Update ${serverName(server)} to assign its bots to spaces.`);
  // This Mac can still be running an older background server until it goes idle.
  if (server === LOCAL) await invoke<string[]>("list_bot_spaces", {}, server);
}

export async function setBotSpace(bot: Bot, space: string | null): Promise<void> {
  const server = serverOfBot(bot);
  await invoke("set_bot_space", { id: bot.id, space }, server);
  await refreshBots(server);
}

/// Reorders only the shown bots, leaving hidden ones in their original slots.
export function placesAfterMove(list: readonly Bot[], visible: readonly Bot[], bot: Bot, to: number): Map<string, number> {
  const shown = new Set(visible.map((b) => b.path));
  const next = visible.filter((b) => b.path !== bot.path);
  next.splice(to, 0, bot);
  let at = 0;
  return new Map(list.map((b, i) => [shown.has(b.path) ? next[at++].path : b.path, i]));
}

export async function moveBot(visible: readonly Bot[], bot: Bot, to: number): Promise<boolean> {
  const places = placesAfterMove(bots, visible, bot, to);
  const writes: Promise<boolean>[] = [];
  for (const [server, list] of byServer) {
    const moved = list.filter((b) => places.has(b.path) && b.order !== places.get(b.path));
    if (!moved.length) continue;
    const at = Object.fromEntries(moved.map((b) => [b.id, places.get(b.path)!]));
    byServer.set(server, list.map((b) => moved.includes(b) ? { ...b, order: at[b.id] } : b));
    writes.push(writing(server, () => invoke("set_bot_order", { places: at }, server)));
  }
  rebuild();
  return (await Promise.all(writes)).every(Boolean);
}

// A read during an optimistic reorder can put rows back at their old places.
const busy = new Map<ServerId, number>();
const owed = new Set<ServerId>();

/// Runs `write` against `server` with its reads held until the last write
/// there answers, then reads it once. A refusal reads it again whatever
/// else was written, which puts its bots back.
async function writing(server: ServerId, write: () => Promise<unknown>): Promise<boolean> {
  busy.set(server, (busy.get(server) ?? 0) + 1);
  const took = await write().then(
    () => true,
    () => false,
  );
  busy.set(server, busy.get(server)! - 1);
  if (!took) owed.add(server);
  if (!busy.get(server) && owed.delete(server)) await refreshBots(server);
  return took;
}

/// Reads `server`'s list again, after a write or on its connect.
export async function refreshBots(server: ServerId = LOCAL): Promise<void> {
  if (busy.get(server)) {
    owed.add(server);
    return;
  }
  try {
    byServer.set(server, await invoke<Bot[]>("list_bots", {}, server));
    answered.add(server);
  } catch (e) {
    // An older server answers `unknown command`: it has no bots to list. A
    // remote that cannot be reached keeps what it last said.
    if (server === LOCAL || String(e).includes("unknown command")) byServer.set(server, []);
  }
  rebuild();
}

/// A remote's bots as last kept on disk, standing in until it answers.
export function keepBots(server: ServerId, list: Bot[]): void {
  if (answered.has(server)) return;
  byServer.set(server, list);
  rebuild();
}

/// What `server` last said, this run or kept from an earlier one, for the
/// cache that outlives a restart.
export const botsOf = (server: ServerId): Bot[] | undefined => byServer.get(server);

function subscribe(listener: () => void): () => void {
  if (!watching) {
    watching = true;
    subscribeServers(rebuild);
  }
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBots(): Bot[] {
  return useSyncExternalStore(subscribe, () => bots);
}

/// The declarations and bot tags available to the switcher and its notifications.
export const botSpaceNames = (): string[] => spaceNames;

export function useBotSpaceNames(): string[] {
  return useSyncExternalStore(subscribe, botSpaceNames);
}

/// Last declarations from a server, including while its connection is down.
export const botSpacesOf = (server: ServerId): string[] | undefined => spacesByServer.get(server);

export async function refreshBotSpaces(server: ServerId): Promise<void> {
  if (server !== LOCAL && !botSpacesOn(server)) return;
  const names = await invoke<string[]>("list_bot_spaces", {}, server).catch(() => null);
  if (!Array.isArray(names)) return;
  spacesByServer.set(server, names);
  rebuild();
}

export async function declareBotSpaces(names: string[]): Promise<void> {
  await invoke("declare_bot_spaces", { names }, LOCAL);
  await refreshBotSpaces(LOCAL);
}

/// The server a bot runs on.
export const serverOfBot = (bot: Bot): ServerId => serverOfPath(bot.path);

/// Lets `bot` merge pull requests itself, or takes that back: a permission in
/// its agent's own settings, written by its server.
export async function setAutoMerge(bot: Bot, on: boolean): Promise<void> {
  const server = serverOfBot(bot);
  await invoke("set_bot_auto_merge", { id: bot.id, on }, server);
  await refreshBots(server);
}

/// Each chat's inbox row, asked of the server that chat runs on.
export async function readPreviews(sessionIds: string[]): Promise<Record<string, BotPreview>> {
  const by = new Map<ServerId, string[]>();
  for (const id of sessionIds) {
    const server = serverOfSession(id);
    by.set(server, [...(by.get(server) ?? []), id]);
  }
  const answers = await Promise.all(
    [...by].map(([server, ids]) =>
      invoke<Record<string, BotPreview>>("bot_previews", { sessionIds: ids }, server).catch(() => ({})),
    ),
  );
  return Object.assign({}, ...answers);
}

/// Keeps each server's list current while `wain bot` changes it from outside
/// the app. A connect needs nothing here: `readServer` reads every server's
/// bots on its `live_state`, which covers a change made while it was down.
export function listenForBots(): () => void {
  const changed = listen("bots_changed", ({ server }) => void refreshBots(server));
  // A greeting is worded from the signed-in account's name.
  const account = listen("account_changed", ({ server }) => void refreshBots(server));
  return () => {
    void changed.then((off) => off());
    void account.then((off) => off());
  };
}

/// The bot `key` names, the way `wain bot send` reads it: its id, else its
/// name in any case, where only one bot has it.
export function botNamed(list: readonly Bot[], key: string): Bot | undefined {
  const byId = list.find((b) => b.id === key);
  if (byId) return byId;
  const name = key.trim().toLowerCase();
  const matches = list.filter((b) => b.name.trim().toLowerCase() === name);
  return matches.length === 1 ? matches[0] : undefined;
}

const trimmed = (path: string) => path.replace(/\/+$/, "");

/// The bot whose chat runs in `cwd`. A bot's session is known by where it
/// runs — its own folder — and by nothing on the index.
export function botAt(list: readonly Bot[], cwd: string): Bot | undefined {
  const at = trimmed(cwd);
  return list.find((b) => trimmed(b.path) === at);
}

/// Whether `id` names a bot, for code outside React. What tells a bot tag from
/// a file mention followed by some id in parentheses.
export function isBotId(id: string): boolean {
  return bots.some((b) => b.id === id);
}

/// Whether `cwd` is a bot's folder, for code outside React.
export function isBotPath(cwd: string | null | undefined): boolean {
  return !!cwd && !!botAt(bots, cwd);
}

/// Whether `sessionId` is a bot's chat or anything it started, at any depth.
/// Bounded, so an index pointing a session at its own ancestor costs a wrong
/// answer rather than a hung render.
export function inBotTree(
  list: readonly Bot[],
  items: readonly SessionIndexItem[],
  sessionId: string,
): boolean {
  return botOf(list, items, sessionId) !== undefined;
}

/// The bot whose chat `sessionId` is part of, or descends from.
export function botOf(
  list: readonly Bot[],
  items: readonly SessionIndexItem[],
  sessionId: string,
): Bot | undefined {
  if (list.length === 0) return undefined;
  const byId = new Map(items.map((i) => [i.sessionId, i]));
  let at = byId.get(sessionId);
  for (let hops = 0; at && hops < 8; hops++) {
    const bot = botAt(list, at.cwd);
    if (bot) return bot;
    // A settled or deleted parent is not held: the adoption bridges it.
    const parent: SessionIndexItem | undefined = at.parentSessionId ? byId.get(at.parentSessionId) : undefined;
    at = parent ?? (at.adoptedBy ? byId.get(at.adoptedBy) : undefined);
  }
  return undefined;
}

/// The session whose browser a bot chat's `sessionId` uses, as the server's
/// `bots::browser_owner` resolves it: the chat's oldest session, since an
/// agent switch adds a newer one and the pages must outlive it (#878). A
/// bot's tasks have browsers of their own, so anything else is `undefined`.
export function botBrowser(
  list: readonly Bot[],
  items: readonly SessionIndexItem[],
  sessionId: string,
): string | undefined {
  const cwd = items.find((i) => i.sessionId === sessionId)?.cwd;
  const bot = cwd === undefined ? undefined : botAt(list, cwd);
  return bot && botChat(items, bot)[0]?.sessionId;
}

/// A bot, its ongoing chat, and the chat's inbox row, for the sidebar.
export type BotEntry = { bot: Bot; session: SessionIndexItem | undefined; preview?: BotPreview };

export function botEntries(
  list: readonly Bot[],
  items: readonly SessionIndexItem[],
  previews: Readonly<Record<string, BotPreview>> = {},
): BotEntry[] {
  return list.map((bot) => {
    const session = botSession(items, bot);
    return { bot, session, preview: session && previews[session.sessionId] };
  });
}

/// The messages a bot's chat opens on before it has a session: Wain Bot's
/// welcome, then the question for the reader's name while no bot knows it. A
/// server from before the greeting sends the welcome alone.
export function greetingOf(bot: Bot): string[] {
  return bot.greeting ?? (bot.welcome ? [bot.welcome] : []);
}

/// One line of a reply for an inbox row: markdown marks and line breaks out.
export function previewLine(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    // Headings and quotes by their line-start marks alone: `#908` mid-line is a PR.
    .replace(/^\s*(?:#{1,6}\s+|>\s?)+/gm, "")
    // Underscores stay: `parse_args` is a name, and agents bold with `*`.
    .replace(/[*`]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/// What a bot row's face carries in its corner. Unread with no reply counted
/// — its last act a reaction, or a turn that said nothing — is a dot in the
/// count's colour: the count's badge with no number read as an alert (#495).
export type BotBadge = { kind: "asking" } | { kind: "count"; replies: number } | { kind: "unread" } | null;

export function botBadge(asking: boolean, unread: boolean, replies: number | undefined): BotBadge {
  if (asking) return { kind: "asking" };
  if (!unread) return null;
  return replies && replies > 0 ? { kind: "count", replies } : { kind: "unread" };
}

/// The bot's chat: its newest session not settled. One ongoing conversation.
export function botSession(
  items: readonly SessionIndexItem[],
  bot: Bot,
): SessionIndexItem | undefined {
  return botChat(items, bot).at(-1);
}

/// Every session of the bot's one conversation, oldest first. Switching agent
/// starts a new session, since each CLI resumes only its own, so the chat the
/// reader sees spans all of them.
export function botChat(items: readonly SessionIndexItem[], bot: Bot): SessionIndexItem[] {
  const at = trimmed(bot.path);
  return items
    // A routine's run shares the folder and is never the conversation.
    .filter((i) => !i.archived && !i.routineRun && trimmed(i.cwd) === at)
    .sort((a, b) => Date.parse(a.created) - Date.parse(b.created));
}
