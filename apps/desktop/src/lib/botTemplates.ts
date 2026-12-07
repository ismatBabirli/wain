import { serverOfBot } from "@/lib/bots";
import { offlineLine, remoteServers, serverName } from "@/lib/servers";
import { LOCAL, type ServerId } from "@/lib/transport";
import type { Bot, BotAvatar } from "@/types/events";

/// A card in the template gallery (#192). The bot itself is made from Wain's
/// own copy in `templates.rs`; a test holds the face and skills to it.
export type BotTemplate = {
  id: string;
  name: string;
  blurb: string;
  avatar: BotAvatar;
  /// Each starter skill's heading, as its first chat lists them.
  skills: readonly string[];
};

/// In the gallery's order. Shipped in the app, so the gallery needs no network.
export const BOT_TEMPLATES: readonly BotTemplate[] = [
  {
    id: "designer",
    name: "Designer",
    blurb: "Map flows, review designs, and refine prototypes.",
    avatar: { shape: "round", hue: 80 },
    skills: ["Flow mapping", "Design-system review", "Prototype critique"],
  },
  {
    id: "senior-software-engineer",
    name: "Senior Software Engineer",
    blurb: "Investigate bugs, test fixes, and review code.",
    avatar: { shape: "boxy", hue: 295 },
    skills: ["Codebase investigation", "Regression testing", "PR review"],
  },
  {
    id: "product-manager",
    name: "Product Manager",
    blurb: "Set priorities, draft specs, and synthesize feedback.",
    avatar: { shape: "organic", hue: 145 },
    skills: ["Spec writing", "Prioritization", "Feedback synthesis"],
  },
];

/// The template a bot was made from, where the app knows it.
export const templateOf = (bot: Bot): BotTemplate | undefined => BOT_TEMPLATES.find((t) => t.id === bot.template);

/// Where Add makes a bot: the server of the bot made last, This Mac with none.
/// Wain Bot is left out, since every Mac makes its own unasked.
export function templateServer(bots: readonly Bot[]): ServerId {
  let last: Bot | undefined;
  // A bot's own Cloud machine holds that bot alone (#258).
  const ownMachine = (bot: Bot) => remoteServers().some((s) => s.id === serverOfBot(bot) && s.cloudBot);
  for (const bot of bots) {
    if (!bot.welcome && !ownMachine(bot) && (!last || Date.parse(bot.created) > Date.parse(last.created))) last = bot;
  }
  return last ? serverOfBot(last) : LOCAL;
}

/// Why Add cannot make a bot on `server` now, or null where it can. A server
/// from before templates would answer `unknown command`.
export function templatesBlocked(server: ServerId): string | null {
  if (server === LOCAL) return null;
  const offline = offlineLine(server);
  if (offline) return offline;
  return remoteServers().some((s) => s.id === server && s.botTemplates)
    ? null
    : `Update ${serverName(server)} to start bots from templates`;
}
