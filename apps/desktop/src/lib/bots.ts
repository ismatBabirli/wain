import { useSyncExternalStore } from "react";

import { remoteServers, subscribeServers } from "@/lib/servers";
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

/// The flat list again, from each shown server's last answer. A remote that is
/// on but unreachable keeps its bots, drawn offline; one turned off or removed
/// takes them with it, as it does its projects.
function rebuild() {
  const next = inOrder([
    ...(byServer.get(LOCAL) ?? []),
    ...remoteServers().flatMap((s) => (s.on ? (byServer.get(s.id) ?? []) : [])),
  ]);
  if (next.length === bots.length && next.every((b, i) => b === bots[i])) return;
  bots = next;
  listeners.forEach((l) => l());
}

/// Placed bots by their `order`, then the rest as listed. The sort is stable,
/// so a tie or a new bot keeps the server order it came in.
export function inOrder(list: readonly Bot[]): Bot[] {
  const at = (b: Bot) => b.order ?? Number.MAX_SAFE_INTEGER;
  return [...list].sort((a, b) => at(a) - at(b));
}

/// A group's identity: its name trimmed and in any case, as the server matches
/// it. `null` is ungrouped, a blank name included.
export const groupKey = (group: string | null | undefined): string | null =>
  group?.trim().toLowerCase() || null;

/// One run of the sidebar's bots: the ungrouped ones, under no header, or a
/// group. `name` is spelled as its first bot spells it.
export type BotSection<T> = { key: string | null; name: string | null; items: T[] };

/// The bots as the sidebar draws them (#183): the ungrouped run first, as
/// before groups, then each group where its first bot sits. The same name on
/// two servers is one group. A run with no bots is left out.
export function botSections<T>(list: readonly T[], botOf: (item: T) => Bot): BotSection<T>[] {
  const ungrouped: BotSection<T> = { key: null, name: null, items: [] };
  const groups = new Map<string, BotSection<T>>();
  for (const item of list) {
    const { group } = botOf(item);
    const key = groupKey(group);
    if (!key) {
      ungrouped.items.push(item);
      continue;
    }
    if (!groups.has(key)) groups.set(key, { key, name: group!.trim(), items: [] });
    groups.get(key)!.items.push(item);
  }
  return [...(ungrouped.items.length ? [ungrouped] : []), ...groups.values()];
}

/// Why `name` cannot name a new group, or a renamed one whose key is `own`:
/// it is blank, or another group's in any case.
export function groupNameProblem(name: string, groups: readonly string[], own: string | null = null): string | null {
  const key = groupKey(name);
  if (!key) return "A group needs a name.";
  const taken = key !== own && groups.find((g) => groupKey(g) === key);
  return taken ? `${taken} is already a group.` : null;
}

/// What ⌥ digits and ⌘⇧↑/↓ step through: the bots in drawn order, less a
/// collapsed group's.
export function drawnBots<T>(list: readonly T[], botOf: (item: T) => Bot, collapsed: readonly string[]): T[] {
  return botSections(list, botOf).flatMap((s) => (s.key && collapsed.includes(s.key) ? [] : s.items));
}

/// A grouped bot's name with its group's name, and a separator after it, off
/// the front (#183's R1): in Wain, "Wain: Senior Engineer" reads "Senior
/// Engineer" and "Wain Manager" reads "Manager". The whole name where it does
/// not start with the group's, or nothing would be left.
export function shortName(name: string, group: string): string {
  const head = name.trim();
  const lead = group.trim();
  if (!lead || head.slice(0, lead.length).toLowerCase() !== lead.toLowerCase()) return name;
  return /^(?:\s*[:\-·]\s*|\s+)(\S.*)$/su.exec(head.slice(lead.length))?.[1] ?? name;
}

/// One group's names, short where that leaves no two alike: two that would
/// read the same keep their whole names.
export function shortNames(names: readonly string[], group: string): string[] {
  const short = names.map((n) => shortName(n, group).toLowerCase());
  return names.map((n, i) =>
    short.indexOf(short[i]) === short.lastIndexOf(short[i]) ? shortName(n, group) : n,
  );
}

/// Every bot's place once `bot` sits at `to` among `group`'s bots, its own
/// unless named, read in drawn order. The groups are taken before the bot
/// leaves its own, so a group whose first bot moves keeps its place. With no
/// groups, `to` is its place in the whole list.
export function placesAfterMove(
  list: readonly Bot[],
  bot: Bot,
  to: number,
  group: string | null | undefined = bot.group,
): Map<string, number> {
  const sections = botSections(list, (b) => b);
  for (const s of sections) s.items = s.items.filter((b) => b.id !== bot.id);
  const key = groupKey(group);
  let into = sections.find((s) => s.key === key);
  if (!into) {
    // The ungrouped run, which is drawn first, had no bots before this one.
    into = { key, name: group?.trim() || null, items: [] };
    if (key) sections.push(into);
    else sections.unshift(into);
  }
  into.items.splice(to, 0, bot);
  return new Map(sections.flatMap((s) => s.items).map((b, i) => [b.id, i]));
}

/// Every bot's place once the group `key` names is the `to`th run drawn, its
/// bots in the order they had. The ungrouped run is always drawn first, so a
/// group can never be put above it.
export function placesAfterGroupMove(list: readonly Bot[], key: string, to: number): Map<string, number> {
  const sections = botSections(list, (b) => b);
  const from = sections.findIndex((s) => s.key === key);
  if (from >= 0) sections.splice(to, 0, ...sections.splice(from, 1));
  return new Map(sections.flatMap((s) => s.items).map((b, i) => [b.id, i]));
}

/// One thing the sidebar's bot drag passes over, in drawn order: a group's
/// header where `item` is null, else a bot. A collapsed group is its header
/// alone, and the ungrouped run has none.
export type BotSlot<T> = { section: BotSection<T>; item: T | null };

export function botSlots<T>(sections: readonly BotSection<T>[], collapsed: readonly string[]): BotSlot<T>[] {
  return sections.flatMap((section) => [
    ...(section.key ? [{ section, item: null }] : []),
    ...(section.key && collapsed.includes(section.key) ? [] : section.items.map((item) => ({ section, item }))),
  ]);
}

/// Where a bot dragged from `from` to `to` among `slots` lands: in the group
/// whose header is the nearest above it, at the count of bots between, or
/// ungrouped above every header. Right under a collapsed group's header is
/// that group's first place.
export function dropTarget<T>(
  slots: readonly BotSlot<T>[],
  from: number,
  to: number,
): { group: string | null; place: number } {
  const next = [...slots];
  next.splice(to, 0, ...next.splice(from, 1));
  let group: string | null = null;
  let place = 0;
  for (const slot of next.slice(0, to)) {
    if (slot.item === null) [group, place] = [slot.section.name, 0];
    else place++;
  }
  return { group, place };
}

/// Whether `server` stores groups. A remote before #183 answers
/// `set_bot_group` with `unknown command`, and one not yet met says nothing.
export const groupsOn = (server: ServerId): boolean =>
  server === LOCAL || remoteServers().some((s) => s.id === server && s.botGroups);

/// Files `list` under `group`, or takes them out of theirs where it is null:
/// Move to group, Ungroup, and a rename, which names every bot in the group.
/// Drawn at once; each server is sent its own bots, and one that refuses is
/// read again, which puts its bots back. Answers whether every server took it.
export async function setBotGroup(list: readonly Bot[], group: string | null): Promise<boolean> {
  const ids = new Map<ServerId, string[]>();
  for (const bot of list) ids.set(serverOfBot(bot), [...(ids.get(serverOfBot(bot)) ?? []), bot.id]);
  const name = group?.trim() || undefined;
  for (const [server, moved] of ids) {
    byServer.set(server, (byServer.get(server) ?? []).map((b) => (moved.includes(b.id) ? { ...b, group: name } : b)));
  }
  rebuild();
  const took = await Promise.all(
    [...ids].map(([server, moved]) =>
      invoke("set_bot_group", { ids: moved, group: name ?? null }, server).then(
        () => true,
        () => refreshBots(server).then(() => false),
      ),
    ),
  );
  return took.every(Boolean);
}

/// The sidebar's drag: moves `bot` to `to` among `group`'s bots, its own
/// unless named, and tells each server whose bots moved where they sit now.
/// The order lives on the bots' own servers, which every client already
/// reads, so a phone shows it too (#63). Drawn at once; a server that refuses
/// is read again, which puts its bots back.
/// Answers whether every server took it.
export async function moveBot(bot: Bot, to: number, group: string | null | undefined = bot.group): Promise<boolean> {
  const name = group?.trim() || undefined;
  const regroup = groupKey(name) !== groupKey(bot.group) ? bot : undefined;
  return place(placesAfterMove(bots, bot, to, name ?? null), regroup && { bot: regroup, group: name });
}

/// The drag of a group's header: the group `key` names becomes the `to`th
/// run drawn, every server told its own bots' places.
export function moveBotGroup(key: string, to: number): Promise<boolean> {
  return place(placesAfterGroupMove(bots, key, to));
}

/// Writes `places`, and `regroup`'s new group first on its own server, drawn
/// at once.
async function place(places: Map<string, number>, regroup?: { bot: Bot; group: string | undefined }): Promise<boolean> {
  const writes: Promise<boolean>[] = [];
  for (const [server, list] of byServer) {
    const moved = list.filter((b) => places.has(b.id) && b.order !== places.get(b.id));
    const filed = regroup && list.find((b) => b.id === regroup.bot.id);
    if (moved.length === 0 && !filed) continue;
    const at = Object.fromEntries(moved.map((b) => [b.id, places.get(b.id)!]));
    byServer.set(
      server,
      list.map((b) =>
        b === filed
          ? { ...b, order: places.get(b.id), group: regroup!.group }
          : moved.includes(b)
            ? { ...b, order: places.get(b.id) }
            : b,
      ),
    );
    writes.push(
      writing(server, async () => {
        // The group goes first: a server refusing it holds the bot where it was.
        if (filed) await invoke("set_bot_group", { ids: [filed.id], group: regroup!.group ?? null }, server);
        if (moved.length) await invoke("set_bot_order", { places: at }, server);
      }),
    );
  }
  rebuild();
  return (await Promise.all(writes)).every(Boolean);
}

// Writes in flight on each server, and the reads put off behind them. A move
// into another group is two writes, each announcing `bots_changed`, and a
// read between them would draw the bot in its new group at its old place.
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

export function useBots(): Bot[] {
  return useSyncExternalStore(
    (l) => {
      if (!watching) {
        watching = true;
        subscribeServers(rebuild);
      }
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => bots,
  );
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
