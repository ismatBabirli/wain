import { useEffect, useState } from "react";

import BotAvatar from "@/components/BotAvatar";
import { SizePicker } from "@/components/BotCloudPickers";
import CloudBotLineRow from "@/components/chat/CloudBotLine";
import { CardRow, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { RowMenu } from "@/components/settings/ServersSettings";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { loadCloudState, money, ORGS_ALONE, sizeLabel, useBotCloudState } from "@/lib/cloud";
import { botAsks, botPhase, serverOfCloudBot, type OrgBot, type OrgBots } from "@/lib/cloudBots";
import { useServers } from "@/lib/servers";
import { invoke, LOCAL } from "@/lib/transport";
import { cn } from "@/lib/utils";

/// Settings → Cloud's Bots card (#258): the size new bots start at, which
/// owners and admins change, and every bot on Cloud in the org with its
/// machine's state and this month's hours and cost. A site without bots on
/// Cloud answers nothing, and the card is not drawn. `clock` is the page's
/// minute read, which reads the card again.
export function BotsSection({ org, clock }: { org: { id: string }; clock: unknown }) {
  const [card, setCard] = useState<(OrgBots & { org: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const state = useBotCloudState();
  const sizes = state?.orgs.find((o) => o.id === org.id);
  useServers();

  useEffect(() => {
    let live = true;
    invoke<OrgBots>("cloud_org_bots", { org: org.id }, LOCAL)
      .then((c) => live && setCard({ ...c, org: org.id }))
      .catch(() => live && setCard(null));
    return () => {
      live = false;
    };
  }, [org.id, clock, tick]);

  const shown = card?.org === org.id ? card : null;
  // An org off Plus or Pro can make no bot here, but still sees the ones it has.
  if (!shown || (!sizes?.bots && !shown.bots.length)) return null;
  const setSize = (size: string) =>
    void invoke("set_cloud_bot_size", { org: org.id, size }, LOCAL)
      .then(() => {
        setError(null);
        setTick((n) => n + 1);
        void loadCloudState(ORGS_ALONE, true);
      })
      .catch((e) => setError(String(e)));
  const month = shown.since && new Date(shown.since).toLocaleDateString([], { month: "long" });

  return (
    <SettingsSection title="Bots" action={month && <span className="text-xs text-muted-foreground">{month}</span>}>
      <SettingsCard>
        <CardRow
          title="Default size for bots"
          detail="New bots on Cloud start at this size"
        >
          {state && sizes ? (
            <SizePicker state={state} org={sizes} size={shown.defaultSize} onChange={setSize} disabled={!shown.manage} chip={false} />
          ) : (
            <span className="text-ui text-muted-foreground tabular-nums">{sizeLabel(shown.defaultSize)}</span>
          )}
        </CardRow>
        {shown.bots.map((bot) => (
          <BotLine key={bot.id} bot={bot} onGone={() => setTick((n) => n + 1)} onError={setError} />
        ))}
      </SettingsCard>
      {error && <p className="px-0.5 text-ui text-destructive">{error}</p>}
    </SettingsSection>
  );
}

function BotLine({ bot, onGone, onError }: { bot: OrgBot; onGone: () => void; onError: (e: string) => void }) {
  const phase = botPhase(bot);
  // The reader's own bot is a row here too; its chat lives where its machine is.
  const server = bot.mine ? serverOfCloudBot(bot.id) : null;
  const shownLine = bot.line && (bot.line.kind === "deletes" || bot.line.kind === "deleted") ? bot.line : null;
  const remove = () =>
    // Its machine is gone already: the row goes, and with it the bot.
    void invoke("drop_cloud_bot", { server }, LOCAL).then(onGone, (e) => onError(String(e)));
  return (
    <CardRow
      icon={<BotAvatar still seed={bot.id} avatar={bot.avatar} className={cn("size-7 shrink-0 scale-[1.18]", !phase && "opacity-50")} />}
      title={bot.name}
      detail={
        phase ? (
          <span className="flex items-center gap-1.5 tabular-nums">
            <span className={cn("size-1.5 shrink-0 rounded-full", bot.phase === "awake" ? "bg-accent-add" : "bg-muted-foreground")} />
            {`${phase} · ${sizeLabel(bot.size)}`}
          </span>
        ) : (
          "No Cloud machine"
        )
      }
      below={shownLine && <CloudBotLineRow line={shownLine} compact />}
    >
      {phase && (
        <span className="pr-1 text-ui font-medium text-foreground tabular-nums">
          {`${Math.floor(bot.seconds / 3600)} h · ${money(bot.cents)}`}
        </span>
      )}
      <RowMenu name={bot.name}>
        {server && phase && (
          <DropdownMenuItem className="text-ui" onSelect={() => botAsks.emit({ server })}>
            Open chat
          </DropdownMenuItem>
        )}
        {server && (
          <DropdownMenuItem
            className="text-ui text-destructive"
            onSelect={() => (phase ? botAsks.emit({ server, delete: true }) : remove())}
          >
            {phase ? "Delete bot…" : "Remove"}
          </DropdownMenuItem>
        )}
        {!server && (
          <DropdownMenuItem className="text-ui" disabled>
            {bot.mine ? "Started on another device" : "Started by someone else"}
          </DropdownMenuItem>
        )}
      </RowMenu>
    </CardRow>
  );
}
