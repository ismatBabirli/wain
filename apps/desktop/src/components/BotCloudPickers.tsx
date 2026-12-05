import { Check, Cpu } from "lucide-react";
import type { ReactNode } from "react";

import ServerFilledIcon from "@/components/icons/ServerFilledIcon";
import OrgBadge from "@/components/OrgBadge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CloudIcon } from "@/components/WainIcons";
import { loadCloudState, money, ORGS_ALONE, orgLine, sizeLabel, type CloudState } from "@/lib/cloud";
import { botPayer, botRefusal, botStartSize, type BotCloudPick } from "@/lib/cloudBots";
import { serverName, useServers } from "@/lib/servers";
import { LOCAL, type ServerId } from "@/lib/transport";
import { cn } from "@/lib/utils";

/// Where a new bot runs (#258): This Mac, a remote, or Wain Cloud, and with
/// Cloud picked, who pays and how big its machine is — the board's three
/// chips, "Cloud · Plorigo · 4 vCPU · 8 GB". `state` null draws no Cloud
/// choice, as for an account Cloud isn't open to.
export function BotMachinePickers({
  state,
  server,
  onServerChange,
  cloud,
  onCloudChange,
  disabled = false,
}: {
  state: CloudState | null;
  server: ServerId;
  onServerChange: (server: ServerId) => void;
  cloud: BotCloudPick | null;
  onCloudChange: (pick: BotCloudPick | null) => void;
  disabled?: boolean;
}) {
  // A relayed machine leaves the list with its server's last bot task there,
  // and would take the bot with it; a bot's own Cloud machine holds its bot alone.
  const remotes = useServers().filter((s) => s.on && !s.via && !s.cloudBot);
  const payer = state && botPayer(state);
  if (!remotes.length && !state) return null;
  const pickCloud = () => {
    if (!state || !payer) return;
    onCloudChange({ org: payer, size: botStartSize(state, payer) });
  };
  return (
    <>
      <DropdownMenu onOpenChange={(open) => open && state && void loadCloudState(ORGS_ALONE, true)}>
        <DropdownMenuTrigger asChild>
          <Chip label="Machine" disabled={disabled}>
            {cloud ? <CloudIcon className="size-3.5 shrink-0 text-muted-foreground" /> : <ServerFilledIcon className="size-3.5 shrink-0 text-muted-foreground" />}
            <span className="truncate text-foreground">{cloud ? "Cloud" : serverName(server)}</span>
          </Chip>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-auto max-w-96 min-w-48 p-[5px]">
          <Item ticked={!cloud && server === LOCAL} onSelect={() => (onCloudChange(null), onServerChange(LOCAL))}>
            {serverName(LOCAL)}
          </Item>
          {remotes.map((s) => (
            <Item
              key={s.id}
              ticked={!cloud && server === s.id}
              disabled={s.status !== "connected"}
              detail={s.status !== "connected" ? "disconnected" : undefined}
              onSelect={() => (onCloudChange(null), onServerChange(s.id))}
            >
              {s.name}
            </Item>
          ))}
          {state &&
            (payer ? (
              <Item ticked={!!cloud} icon={<CloudIcon className="size-4 shrink-0" />} onSelect={pickCloud}>
                Cloud
              </Item>
            ) : (
              <div className="flex items-start gap-2.5 rounded-md px-2 py-[7px] text-ui">
                <CloudIcon className="mt-px size-4 shrink-0 text-muted-foreground opacity-70" />
                <span className="flex min-w-0 flex-col gap-px">
                  <span className="font-medium text-muted-foreground">Cloud</span>
                  <span className="text-xs leading-[15px] text-muted-foreground">
                    {state.orgs[0] ? botRefusal(state.orgs[0]) : "Bots on Cloud need Plus or Pro"}
                  </span>
                </span>
              </div>
            ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {cloud && state && <BotCloudChips state={state} pick={cloud} onChange={onCloudChange} disabled={disabled} />}
    </>
  );
}

/// The organization and size chips of a bot's Cloud machine. `orgLocked`
/// draws the org as it is, for Edit bot, where only the size moves.
export function BotCloudChips({
  state,
  pick,
  onChange,
  disabled = false,
  orgLocked = false,
}: {
  state: CloudState;
  pick: BotCloudPick;
  onChange: (pick: BotCloudPick) => void;
  disabled?: boolean;
  orgLocked?: boolean;
}) {
  const org = (
    <>
      <OrgBadge org={pick.org} className="size-4 rounded-[4px] text-[9px]" />
      <span className="truncate text-foreground">{pick.org.name}</span>
    </>
  );
  return (
    <>
      {orgLocked ? (
        <span className="flex h-7 items-center gap-1.5 px-1.5 text-ui">{org}</span>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Chip label="Organization" disabled={disabled}>
              {org}
            </Chip>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-[300px] p-[5px]">
            <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">
              Which organization pays?
            </DropdownMenuLabel>
            {state.orgs.map((o) => {
              const refused = botRefusal(o);
              return refused ? (
                <div key={o.id} className="flex items-center gap-2.5 rounded-md px-2 py-[7px] text-ui">
                  <OrgBadge org={o} className="size-5 text-[11px] opacity-45" />
                  <OrgLines name={o.name} detail={refused} muted />
                </div>
              ) : (
                <DropdownMenuItem
                  key={o.id}
                  className={cn("gap-2.5 px-2 py-[7px] text-ui", o.id === pick.org.id && "bg-[var(--fill-soft,var(--muted))]")}
                  onSelect={() => onChange({ org: o, size: o.blocked[pick.size] ? botStartSize(state, o) : pick.size })}
                >
                  <OrgBadge org={o} className="size-5 text-[11px]" />
                  <OrgLines name={o.name} detail={orgLine(o)} />
                  {o.id === pick.org.id ? <Tick /> : <span className="size-3.5 shrink-0" />}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <SizePicker state={state} org={pick.org} size={pick.size} onChange={(size) => onChange({ ...pick, size })} disabled={disabled} />
    </>
  );
}

/// The size chip and its menu: each size with its rate, sizes above the plan
/// greyed with the plan they need.
export function SizePicker({
  state,
  org,
  size,
  onChange,
  disabled = false,
  chip = true,
}: {
  state: CloudState;
  org: { blocked: Record<string, string> };
  size: string;
  onChange: (size: string) => void;
  disabled?: boolean;
  /// The bare chip, as the pickers draw it; false for the hairline box Settings draws.
  chip?: boolean;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {chip ? (
          <Chip label="Machine size" disabled={disabled}>
            <Cpu className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={2.2} />
            <span className="text-foreground tabular-nums">{sizeLabel(size)}</span>
          </Chip>
        ) : (
          <button
            type="button"
            disabled={disabled}
            aria-label="Default size for bots"
            className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-card px-2.5 text-ui font-medium tabular-nums ring-1 ring-hairline disabled:cursor-default disabled:opacity-60 dark:bg-veil-strong"
          >
            {sizeLabel(size)}
            <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden className="shrink-0 text-muted-foreground">
              <path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={chip ? "start" : "end"} className="w-[270px] p-[5px]">
        <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">Machine size</DropdownMenuLabel>
        {state.sizes.map((s) => {
          const needs = org.blocked[s.id];
          return (
            <DropdownMenuItem
              key={s.id}
              disabled={!!needs}
              className="flex items-center gap-2.5 rounded-md p-2 text-ui"
              onSelect={() => onChange(s.id)}
            >
              <span className="grow font-medium text-foreground tabular-nums">{sizeLabel(s.id)}</span>
              <span className="text-xs text-muted-foreground tabular-nums">{needs ?? `${money(s.perHourCents)}/h`}</span>
              {size === s.id ? <Tick /> : <span className="size-3.5 shrink-0" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const Tick = () => <Check className="ml-auto size-3.5 shrink-0" strokeWidth={2.4} />;

function OrgLines({ name, detail, muted = false }: { name: string; detail: string; muted?: boolean }) {
  return (
    <span className="flex min-w-0 grow flex-col gap-px">
      <span className={cn("truncate font-medium", muted ? "text-muted-foreground" : "text-foreground")}>{name}</span>
      <span className="truncate text-xs leading-[15px] text-muted-foreground tabular-nums">{detail}</span>
    </span>
  );
}

/// One chip of the row: 28px, a 14px glyph, the board's spacing.
function Chip({ label, disabled, children, ...props }: { label: string; disabled: boolean; children: ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={disabled}
      aria-label={label}
      className="h-7 max-w-44 gap-1.5 px-1.5 text-ui"
      {...props}
    >
      {children}
    </Button>
  );
}

function Item({
  ticked,
  disabled,
  detail,
  icon,
  onSelect,
  children,
}: {
  ticked: boolean;
  disabled?: boolean;
  detail?: string;
  icon?: ReactNode;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenuItem disabled={disabled} className="gap-2.5 px-2 py-[7px] text-ui" onSelect={onSelect}>
      {icon}
      <span className="truncate">{children}</span>
      {detail && <span className="ml-auto shrink-0 pl-3 opacity-70">{detail}</span>}
      {ticked ? <Tick /> : <span className="ml-auto size-3.5 shrink-0" />}
    </DropdownMenuItem>
  );
}
