import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, ChevronDown, ChevronRight, Cpu, MemoryStick } from "lucide-react";
import { useState, type ReactNode } from "react";

import OrgBadge from "@/components/OrgBadge";
import ShortcutKeys from "@/components/ShortcutKeys";
import { KindIcon } from "@/components/settings/ServerIcons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { BoatIcon, CloudIcon } from "@/components/WainIcons";
import {
  cloudRow,
  githubConnectUrl,
  githubSlug,
  loadCloudState,
  money,
  orgLine,
  plansUrl,
  setCloudPick,
  sizeLabel,
  sizeParts,
  startingSize,
  useCloudPick,
  useCloudState,
  type CloudAction,
  type CloudOrgState,
  type CloudPick,
  type CloudState,
} from "@/lib/cloud";
import { askCloudSettings, boatRow, boatStartingSize, loadBoat, useBoat } from "@/lib/cloudBoat";
import { basename } from "@/lib/format";
import { checkoutsOf, isStandIn, nextCheckout, soleServer } from "@/lib/projectGroups";
import { localServer, pickable, remoteServers, serverConnected, serverName, useServers } from "@/lib/servers";
import { displayPath, LOCAL, serverOfPath } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type { Project, ServerKind } from "@/types/events";

/// Where a new task runs: Wain Cloud first where the repo's organization can
/// pay for it (#256), the reader's own Boat beside it once connected (#260),
/// then the picked project's checkouts, with the caller's stand-in on each
/// machine lacking one (#340). A project only on This Mac with no Cloud row
/// draws nothing, since no name is what says local.
export default function MachineSelector({
  projects,
  value,
  onSelect,
}: {
  projects: Project[];
  value: string | null;
  onSelect: (path: string) => void;
}) {
  useServers();
  const all = value ? checkoutsOf(projects, value) : [];
  const current = all.find((p) => p.path === value);
  const slug = githubSlug(current?.remote);
  const state = useCloudState(slug);
  const row = cloudRow(state);
  const boat = boatRow(useBoat(), state);
  const pick = useCloudPick(current?.remote);
  if (!current) return null;
  const checkouts = all.filter((p) => pickable(serverOfPath(p.path)));
  // A draft or a session's project can still point at a cloud task's checkout,
  // or one on a relayed machine. It is named but not listed, so the reader can
  // move off it and never onto one.
  const stranded = !checkouts.includes(current);
  const cloud = row.kind !== "hidden" || boat.kind !== "hidden";
  if (stranded && !checkouts.length && !cloud) return null;
  const only = !stranded && checkouts.length === 1;
  if (only && serverOfPath(current.path) === LOCAL && !cloud) return null;

  const button = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={only && !cloud}
      className={cn(
        "max-w-48 gap-1.5 px-1.5 text-ui text-muted-foreground disabled:opacity-100",
        pick && "bg-(--fill-soft,var(--muted)) px-2",
      )}
    >
      {pick ? (
        <PickedCloud pick={pick} />
      ) : (
        <>
          <KindIcon kind={kindOf(serverOfPath(current.path))} className="size-3.5 shrink-0" />
          <span className="truncate">{checkoutLabel(current, stranded ? all : checkouts, basename)}</span>
        </>
      )}
      {!(only && !cloud) && <ChevronDown className="size-3 shrink-0 opacity-70" strokeWidth={2.4} />}
    </Button>
  );

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open || !slug) return;
        void loadCloudState(slug, true);
        void loadBoat();
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
        </TooltipTrigger>
        {pick ? (
          <TooltipContent side="top" className="max-w-none whitespace-nowrap">
            {pick.host === "boat"
              ? `Your Boat · ${sizeLabel(pick.size)} · Billed by Boat`
              : `Cloud · ${sizeLabel(pick.size)} · ${pick.org.name} pays`}
          </TooltipContent>
        ) : (
          // Same test as the chord's own gate in `App`, so the hint never names
          // a key that is unbound — every other machine offline included. The
          // chord steps real checkouts alone.
          nextCheckout(checkouts.filter((p) => !isStandIn(p.path)), current.path) && (
            <TooltipContent side="top" className="max-w-none whitespace-nowrap">
              Next server
              <ShortcutKeys ids={["server.next"]} />
            </TooltipContent>
          )
        )}
      </Tooltip>

      <DropdownMenuContent align="start" className="w-[300px] p-[5px]">
        {state && cloud && (
          <>
            {row.kind === "one" && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={ROW} trailingIcon={<More />}>
                  <CloudIcon className="size-4 shrink-0" />
                  <Lines title="Cloud" badge={row.org} detail={`${money(row.org.leftCents)} left`} />
                  {row.org.low && <LowMark />}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-[270px] p-[5px]" sideOffset={6}>
                  <Sizes state={state} org={row.org} repo={slug!} pick={pick} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {row.kind === "many" && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={ROW} trailingIcon={<More />}>
                  <CloudIcon className="size-4 shrink-0" />
                  <Lines title="Cloud" detail={`${row.orgs.length} organizations`} />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-[280px] p-[5px]" sideOffset={6}>
                  <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-ui font-medium text-muted-foreground">
                    Which organization pays?
                  </DropdownMenuLabel>
                  {row.orgs.map((org) =>
                    org.refused ? (
                      <div key={org.id} className={cn(ROW, "opacity-60")}>
                        <OrgBadge org={org} />
                        <Lines title={org.name} detail={org.refused.message} />
                      </div>
                    ) : (
                      <DropdownMenuSub key={org.id}>
                        <DropdownMenuSubTrigger
                          className={ROW}
                          trailingIcon={pick && !pick.host && pick.org.id === org.id ? <Tick /> : <More />}
                        >
                          <OrgBadge org={org} />
                          <Lines title={org.name} detail={orgLine(org)} />
                          {org.low && <LowMark />}
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="w-[270px] p-[5px]" sideOffset={6}>
                          <Sizes state={state} org={org} repo={slug!} pick={pick} />
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    ),
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {row.kind === "greyed" && <GreyedCloud state={state} org={row.org} reason={row.reason} action={row.action} />}
            {boat.kind === "ready" && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className={ROW} trailingIcon={<More />}>
                  <BoatIcon className="size-4 shrink-0" />
                  <Lines title="Your Boat" detail="Billed by Boat" />
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-[230px] p-[5px]" sideOffset={6}>
                  <BoatSizes state={state} org={boat.org} repo={slug!} sizes={boat.sizes} pick={pick} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {boat.kind === "greyed" && (
              <div className="flex items-start gap-2.5 rounded-md px-2 py-[7px] text-ui">
                <BoatIcon className="mt-px size-4 shrink-0 text-muted-foreground opacity-70" />
                <span className="flex min-w-0 grow flex-col items-start gap-px">
                  <Lines title="Your Boat" muted detail={<span className="whitespace-normal">{boat.reason}</span>} />
                  {boat.fix && (
                    <Button variant="outline" size="xs" className="mt-1.5 h-[22px] px-2 text-ui font-medium" onClick={askCloudSettings}>
                      Fix
                    </Button>
                  )}
                </span>
              </div>
            )}
            {checkouts.length > 0 && <DropdownMenuSeparator className="mx-0 my-1" />}
          </>
        )}
        {checkouts.map((checkout) => {
          const server = serverOfPath(checkout.path);
          const reachable = serverConnected(server);
          return (
            <DropdownMenuItem
              key={checkout.path}
              // A stand-in's path is where a clone would go, not a folder there.
              title={isStandIn(checkout.path) ? undefined : displayPath(checkout.path)}
              disabled={!reachable}
              className={ROW}
              onSelect={() => {
                setCloudPick(null);
                onSelect(checkout.path);
              }}
            >
              <KindIcon kind={kindOf(server)} className="size-4 shrink-0" />
              <Lines
                title={checkoutLabel(checkout, checkouts, (path) => path)}
                detail={reachable ? machineDetail(server) : "disconnected"}
              />
              {!pick && checkout.path === current.path ? <Tick /> : <span className="size-3.5 shrink-0" />}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/// Every row's shape, the board's: a 16px glyph, two lines, a trailing mark.
const ROW = "flex items-center gap-2.5 rounded-md px-2 py-[7px] text-ui";

const More = () => <ChevronRight className="ml-auto size-3 shrink-0 text-muted-foreground" strokeWidth={2.4} />;
const Tick = () => <Check className="ml-auto size-3.5 shrink-0" strokeWidth={2.4} />;

function Lines({ title, detail, badge, muted }: { title: string; detail: ReactNode; badge?: CloudOrgState | null; muted?: boolean }) {
  return (
    <span className="flex min-w-0 grow flex-col gap-px">
      <span className="flex items-center gap-1.5">
        <span className={cn("truncate font-medium", muted ? "text-muted-foreground" : "text-foreground")}>{title}</span>
        {badge && <OrgBadge org={badge} small className={cn(muted && "opacity-55")} />}
      </span>
      <span className="truncate text-xs leading-[15px] text-muted-foreground tabular-nums">{detail}</span>
    </span>
  );
}

/// "80% used" at the end of a Cloud row (#255): the org is at its 80% warning.
function LowMark() {
  return (
    <span className="flex h-5 shrink-0 items-center rounded-md bg-accent-command/18 px-[7px] text-xs leading-[15px] font-medium text-foreground tabular-nums">
      80% used
    </span>
  );
}

/// The size menu: each size with its rate, the default marked, sizes above
/// the plan greyed with the plan they need. Picking one picks Cloud.
function Sizes({ state, org, repo, pick }: { state: CloudState; org: CloudOrgState; repo: string; pick: CloudPick | null }) {
  const ticked = pick && !pick.host && pick.org.id === org.id ? pick.size : startingSize(state, org);
  return state.sizes.map((size) => {
    const needs = org.blocked[size.id];
    return (
      <DropdownMenuItem
        key={size.id}
        disabled={!!needs}
        className="flex items-center gap-2.5 rounded-md p-2 text-ui"
        onSelect={() => setCloudPick({ repo, org, size: size.id })}
      >
        <span className="flex grow items-center gap-1.5">
          <span className={cn("font-medium tabular-nums", needs ? "text-muted-foreground" : "text-foreground")}>
            {sizeLabel(size.id)}
          </span>
          {size.id === state.defaultSize && (
            <span className="rounded-[4px] px-[5px] text-xs leading-[14px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]">
              Default
            </span>
          )}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">{needs ?? `${money(size.perHourCents)}/h`}</span>
        {ticked === size.id ? <Tick /> : <span className="size-3.5 shrink-0" />}
      </DropdownMenuItem>
    );
  });
}

/// The sizes Boat offers this account, of Cloud's, with no rate: Boat bills
/// them. Picking one picks Your Boat.
function BoatSizes({
  state,
  org,
  repo,
  sizes,
  pick,
}: {
  state: CloudState;
  org: CloudOrgState;
  repo: string;
  sizes: string[];
  pick: CloudPick | null;
}) {
  const ticked = pick?.host === "boat" ? pick.size : boatStartingSize(state, sizes);
  return sizes.map((size) => (
    <DropdownMenuItem
      key={size}
      className="flex items-center gap-2.5 rounded-md p-2 text-ui"
      onSelect={() => setCloudPick({ repo, org, size, host: "boat" })}
    >
      <span className="grow font-medium text-foreground tabular-nums">{sizeLabel(size)}</span>
      {ticked === size ? <Tick /> : <span className="size-3.5 shrink-0" />}
    </DropdownMenuItem>
  ));
}

/// Cloud that can't be picked: the reason in place of the balance, and the
/// one button that can change it, which opens the website.
function GreyedCloud({
  state,
  org,
  reason,
  action,
}: {
  state: CloudState;
  org: CloudOrgState | null;
  reason: string;
  action: CloudAction | null;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const act = async () => {
    if (!action) return;
    setFailed(null);
    try {
      const url =
        action.kind === "github" ? await githubConnectUrl(action.org.id) : state.site ? plansUrl(state.site, action.org) : null;
      if (url) await openUrl(url);
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="flex items-start gap-2.5 rounded-md px-2 py-[7px] text-ui">
      <CloudIcon className="mt-px size-4 shrink-0 text-muted-foreground opacity-70" />
      <span className="flex min-w-0 grow flex-col items-start gap-px">
        <Lines title="Cloud" badge={org} muted detail={failed ?? reason} />
        {action && (
          <Button
            variant="outline"
            size="xs"
            className="mt-1.5 h-[22px] px-2 text-ui font-medium"
            onClick={() => void act()}
          >
            {action.kind === "github" ? "Connect GitHub" : action.label}
          </Button>
        )}
      </span>
    </div>
  );
}

/// The button with Cloud or Your Boat picked: the size as a CPU and a memory chip.
function PickedCloud({ pick }: { pick: CloudPick }) {
  const parts = sizeParts(pick.size);
  const Icon = pick.host === "boat" ? BoatIcon : CloudIcon;
  return (
    <>
      <Icon className="size-3.5 shrink-0" />
      <span className="text-foreground">{pick.host === "boat" ? "Your Boat" : "Cloud"}</span>
      {parts && (
        <span className="flex items-center gap-1 text-foreground tabular-nums">
          <Cpu className="size-3 shrink-0 opacity-70" strokeWidth={2.2} />
          {parts.vcpu}
          <MemoryStick className="ml-1 size-3 shrink-0 opacity-70" strokeWidth={2.2} />
          {parts.gb}
        </span>
      )}
    </>
  );
}

const KIND_WORD: Record<ServerKind, string> = {
  mac: "Mac",
  linux: "Linux",
  windows: "Windows",
  boat: "Boat sandbox",
  cloud: "Cloud",
  server: "Server",
};

const kindOf = (server: string): ServerKind | undefined =>
  server === LOCAL ? (localServer()?.kind ?? "mac") : remoteServers().find((s) => s.id === server)?.kind;

/// The second line of a machine's row: This Mac's own name, else what it is.
function machineDetail(server: string): string {
  if (server === LOCAL) return localServer()?.name ?? KIND_WORD.mac;
  const kind = kindOf(server);
  return kind ? KIND_WORD[kind] : KIND_WORD.server;
}

/// A checkout among its project's others: its machine, its folder where that
/// machine holds two, and the folder alone where every one is on This Mac.
function checkoutLabel(checkout: Project, checkouts: Project[], folder: (path: string) => string): string {
  const server = serverOfPath(checkout.path);
  const path = folder(displayPath(checkout.path));
  // One checkout alone, listed only beside Cloud, is named by its machine.
  if (soleServer(checkouts) === LOCAL && checkouts.length > 1) return path;
  const twoHere = checkouts.filter((p) => serverOfPath(p.path) === server).length > 1;
  return twoHere ? `${serverName(server)} · ${path}` : serverName(server);
}
