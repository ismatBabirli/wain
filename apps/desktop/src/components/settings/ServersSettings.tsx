import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowUpFromLine, Bot, Check, ChevronDown, Copy, ExternalLink, MoreHorizontal, Plus, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type SVGProps } from "react";

import PairPhoneDialog from "@/components/PairPhoneDialog";
import LeftoverServers from "@/components/settings/LeftoverServers";
import CommandChip from "@/components/settings/CommandChip";
import { CancelOrConfirm } from "@/components/settings/InRowConfirm";
import SettingsHeaderAction from "@/components/settings/headerAction";
import { KindIcon } from "@/components/settings/ServerIcons";
import {
  CardRow,
  IconTile,
  Note,
  Notes,
  RowIconButton,
  SettingsCard,
  SettingsSection,
  TitleChip,
} from "@/components/settings/SettingsCard";
import ServerSetupDialog from "@/components/settings/ServerSetupDialog";
import TailscaleSetup, { TailscaleChoice, TailscaleGuideNote } from "@/components/settings/TailscaleSetup";
import { SpaceNameField } from "@/components/settings/SpacesSettings";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import Spinner from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { CloudIcon, PhoneIcon, RemoteIcon, ShareIcon, TailscaleIcon } from "@/components/WainIcons";
import { useCopied } from "@/hooks/useCopied";
import { useRemoteAccess, useServerOrgs } from "@/hooks/useServerOrgs";
import { boatAsleep, resumeBoat } from "@/lib/boat";
import { sizeLabel } from "@/lib/cloud";
import { botAsks } from "@/lib/cloudBots";
import { relativeTime } from "@/lib/format";
import { DEVICE, MACHINE } from "@/lib/platform";
import { connectsVia, orgsOf, reasonOf, sameHost, serverCards, TAILNET_ONLY, type OrgFilter } from "@/lib/serverOrgs";
import { serverName, useLocalServer, useServers } from "@/lib/servers";
import { invoke, listen, LOCAL, type ServerId } from "@/lib/transport";
import { unfinishedWarning } from "@/lib/serverCache";
import { cn } from "@/lib/utils";
import OrgBadge from "@/components/OrgBadge";
import type {
  AssistantSummary,
  Failure,
  Fix,
  LinkedOrg,
  LinkState,
  Pairing,
  RemoteAccess,
  ServerInfo,
  ServerKind,
  Stage,
} from "@/types/events";

type TrustHost = Extract<Fix, { kind: "trust_host" }>;

/// Remote MCP's UI, dev builds only until Wain accounts land (#900).
/// `wain_proto::REMOTE_MCP` is the server's half; flip both together.
const REMOTE_MCP = import.meta.env.DEV;

/// Where a link page opens before any server has said which site holds it.
const DEFAULT_SITE = "https://www.wainhq.com";

const STAGE_LABELS: Record<Stage, string> = {
  connecting: "Connecting…",
  finding: "Finding the server…",
  starting: "Starting the server…",
};

/// What a row says after how it connects: a connect's step or a sandbox's
/// state. Never "On" or "Off": the switch says that.
function stateOf(server: ServerInfo): ReactNode {
  if (!server.on) return null;
  if (server.boat?.phase === "resuming") return "Resuming… This can take a few minutes.";
  if (server.boat?.phase === "stopped") return server.boat.note ? `Stopped · ${server.boat.note}` : "Stopped";
  if (server.boat?.warning && server.boat.stopsAt)
    return `Stops in ${Math.max(1, Math.ceil((new Date(server.boat.stopsAt).getTime() - Date.now()) / 60_000))} min`;
  if (server.status === "connecting" && server.stage) return STAGE_LABELS[server.stage];
  return null;
}

/// Why a switched-on server is not connected, which stands in for its whole
/// line: "Not reachable" says more than an address that does not answer.
function failureOf(server: ServerInfo): string | null {
  if (!server.on || server.status !== "disconnected") return null;
  const reason = server.boat?.note ?? server.error;
  return reason ? reasonOf(reason) : null;
}

/// How a server is reached, its address masked and set in mono.
function Via({ server }: { server: ServerInfo }) {
  const { route, address } = connectsVia(server);
  return (
    <>
      {route}
      {address && (
        <>
          {" · "}
          <code className="font-mono text-xs">{address}</code>
        </>
      )}
    </>
  );
}

/// Starts a server's link flow and opens its approve page with `org` picked,
/// which is how a server moves between orgs too: approving a server that
/// holds a link moves its row (#874).
async function linkTo(server: ServerId, org: LinkedOrg | null) {
  const pending = await invoke<{ url: string }>("org_link_start", {}, server);
  await openUrl(org ? `${pending.url}&org=${encodeURIComponent(org.id)}` : pending.url);
}

/// A server just added is not connected for a moment, and the link flow is
/// the server's own, so it is asked until it answers.
async function linkWhenUp(server: ServerId, org: LinkedOrg) {
  for (let i = 0; i < 30; i++) {
    try {
      return await linkTo(server, org);
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/// Every Wain server this app shows. Once one is linked to an org at
/// wainhq.com, one card per org and one for those linked to none; until
/// then, one plain card. A remote one's projects and sessions join the
/// sidebar while it is connected and stay, dimmed, while it is not — its
/// agents keep running there either way.
export default function ServersSettings() {
  const all = useServers();
  const local = useLocalServer();
  // A relayed machine is its own server's to add and remove.
  const servers = all.filter((s) => !s.cloud && !s.via);
  // A bot's own Cloud machine (#258) links to no org: it is its org's by
  // being billed there, and takes a row on that org's card.
  const machines = servers.filter((s) => !s.cloudBot);
  const links = useServerOrgs([
    { id: LOCAL, connected: local?.status === "connected" },
    ...machines.map((s) => ({ id: s.id, connected: s.status === "connected" })),
  ]);
  const orgOf = (id: ServerId): LinkedOrg | null => {
    const billed = servers.find((s) => s.id === id && s.cloudBot)?.cloudMachine?.org;
    return billed ? { ...billed, slug: "" } : links.orgOf(id);
  };
  const ids = [LOCAL, ...servers.map((s) => s.id)];
  const orgs = orgsOf(ids.map(orgOf), links.orgOf(LOCAL)?.id);
  const [filter, setFilter] = useState<OrgFilter>("all");
  const page = serverCards(ids, orgOf, orgs, filter);
  const site = links.site ?? DEFAULT_SITE;

  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  // Per server, its tasks last seen unfinished, read as Remove is asked.
  // Absent while that read runs, which holds Remove, so the warning cannot
  // land after the machine is gone.
  const [unfinished, setUnfinished] = useState<Record<string, string[]>>({});
  const askRemove = (id: string) => {
    setUnfinished(({ [id]: _, ...rest }) => rest);
    setConfirming(id);
    void invoke<string[]>("server_unfinished", { id }, LOCAL)
      .catch(() => [])
      .then((titles) => setUnfinished((all) => ({ ...all, [id]: titles })));
  };
  const [renaming, setRenaming] = useState<string | null>(null);
  const [updates, setUpdates] = useState<Record<string, UpdateState>>({});
  const patchUpdate = (id: string, next: UpdateState) =>
    setUpdates((all) => ({ ...all, [id]: { ...all[id], ...next } }));
  const checkUpdate = (id: string) => {
    patchUpdate(id, { checking: true, said: undefined });
    invoke<string | null>("check_server_update", { id }, LOCAL)
      .then((latest) => {
        patchUpdate(id, { checking: false, said: latest ? undefined : "Up to date." });
        // A verdict, not a state: it retires the way the app's own check does.
        if (!latest) setTimeout(() => setUpdates((all) => all[id]?.said === "Up to date." ? { ...all, [id]: { ...all[id], said: undefined } } : all), 4000);
      })
      .catch((e) => patchUpdate(id, { checking: false, said: String(e) }));
  };
  const update = (id: string) => {
    patchUpdate(id, { busy: true, said: undefined });
    invoke<string>("update_server", { server: id }, LOCAL)
      .then((answer) => patchUpdate(id, { busy: false, said: answer === "current" ? "No newer release is out yet." : undefined }))
      .catch((e) => patchUpdate(id, { busy: false, said: String(e) }));
  };
  // Why the last link, move or unlink from a row ended badly, per server.
  const [linkErrors, setLinkErrors] = useState<Record<string, string>>({});
  const linkAction = (id: string, act: () => Promise<unknown>) => {
    setLinkErrors(({ [id]: _, ...rest }) => rest);
    act().catch((e) => setLinkErrors((all) => ({ ...all, [id]: String(e) })));
  };
  const orgMenu = (id: string): OrgMenu => ({
    orgs,
    current: links.orgOf(id),
    onMove: (org) => linkAction(id, () => linkTo(id, org)),
    onUnlink: () => {
      setRenaming(null);
      setConfirming(`unlink:${id}`);
    },
  });
  const unlink = (id: string) =>
    linkAction(id, async () => {
      const done = await invoke<{ warning: string | null }>("org_unlink", {}, id);
      if (done.warning) throw done.warning;
    });
  // The host-key question for a saved row, whose loop parked on it.
  const [trusting, setTrusting] = useState<{ server: ServerInfo; fix: TrustHost } | null>(null);
  const [pairing, setPairing] = useState<{ id: ServerId; name: string } | null>(null);
  const [pairingPhone, setPairingPhone] = useState<{ id: ServerId; name?: string; label: string } | null>(null);
  // A server with no Wain on it, being set up: from its row, or from Add.
  const [installing, setInstalling] = useState<{
    line: string;
    name: string;
    connect: () => Promise<string>;
  } | null>(null);

  // A filter left on an org nothing is in any more falls back to every org.
  useEffect(() => {
    if (filter !== "all" && filter !== "none" && !orgs.some((o) => o.id === filter)) setFilter("all");
  }, [filter, orgs]);

  const row = (id: string) => {
    const link = links.links[id];
    const error = linkErrors[id] ?? link?.error ?? null;
    if (id === LOCAL)
      return (
        <ThisMacRow
          key={id}
          link={link}
          linkError={error}
          menu={orgMenu(id)}
          onCancelLink={() => linkAction(id, () => invoke("org_link_cancel", {}, id))}
          onPair={() => setPairingPhone({ id: LOCAL, label: `this ${MACHINE}` })}
          confirming={confirming === `unlink:${id}`}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            unlink(id);
          }}
          onAssistant={REMOTE_MCP ? () => setPairing({ id: LOCAL, name: serverName(LOCAL) }) : undefined}
        />
      );
    const server = servers.find((s) => s.id === id)!;
    if (server.cloudBot) return <BotMachineRow key={id} server={server} />;
    const connected = server.status === "connected";
    const state = updates[server.id] ?? {};
    return (
      // The row stays laid out under the field, hidden, so renaming moves
      // nothing: the row is as tall as its detail and fix make it, which a
      // one-line field in its place was not.
      <div key={server.id} className="relative">
        {renaming === server.id && (
          <div className="absolute inset-0 z-10 flex flex-col justify-center px-2">
            <SpaceNameField
              label={`Rename ${server.name}`}
              initial={server.named ? server.name : ""}
              action="Save"
              placeholder={server.ssh ?? server.url}
              allowEmpty
              onCancel={() => setRenaming(null)}
              onCommit={(name) => {
                setRenaming(null);
                void invoke("rename_server", { id: server.id, name }, LOCAL).catch(console.error);
              }}
            />
          </div>
        )}
        <RemoteRow
          server={server}
          hidden={renaming === server.id}
          link={link}
          linkError={error}
          menu={orgMenu(server.id)}
          onCancelLink={() => linkAction(id, () => invoke("org_link_cancel", {}, id))}
          onTrust={(fix) => setTrusting({ server, fix })}
          onPair={() => setPairingPhone({ id: server.id, name: server.named ? server.name : undefined, label: server.name })}
          update={state}
          onUpdate={() => update(server.id)}
          onUpdateLine={(next) => patchUpdate(server.id, next)}
          onRetry={
            !server.on || server.status !== "disconnected" || boatAsleep(server)
              ? undefined
              : server.fix?.kind === "install"
                ? () =>
                    setInstalling({
                      line: server.ssh!,
                      name: server.name,
                      connect: async () => {
                        await invoke("set_server_on", { id: server.id, on: true }, LOCAL);
                        return server.id;
                      },
                    })
                : () => void invoke("set_server_on", { id: server.id, on: true }, LOCAL).catch(console.error)
          }
          onRename={() => {
            setConfirming(null);
            setRenaming(server.id);
          }}
          onCheckUpdate={connected ? () => checkUpdate(server.id) : undefined}
          onAssistant={REMOTE_MCP && connected ? () => setPairing({ id: server.id, name: server.name }) : undefined}
          confirming={confirming === server.id || confirming === `unlink:${server.id}` ? (confirming === server.id ? "Remove" : "Unlink") : null}
          warning={confirming === server.id ? unfinishedWarning(unfinished[server.id]) : null}
          reading={confirming === server.id && !unfinished[server.id]}
          onRemove={() => askRemove(server.id)}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            setConfirming(null);
            if (confirming === `unlink:${server.id}`) unlink(server.id);
            else void invoke("remove_server", { id: server.id }, LOCAL).catch(console.error);
          }}
        />
      </div>
    );
  };

  return (
    <>
      <SettingsHeaderAction>
        <div className="ml-auto flex items-center gap-2">
          {page.headed && (
            <OrgFilterMenu
              orgs={orgs}
              value={filter}
              onPick={setFilter}
              onNew={() => void openUrl(`${site}/app/new`).catch(console.error)}
            />
          )}
          <Button variant="secondary" size="sm" onClick={() => setAdding(true)}>
            <Plus />
            Add server
          </Button>
        </div>
      </SettingsHeaderAction>

      <div className="flex flex-col gap-6">
        <LeftoverServers machines={[LOCAL, ...machines.map((s) => s.id)]} />
        {page.groups.map((group) =>
          page.headed ? (
            <SettingsSection
              key={group.org?.id ?? "none"}
              icon={<OrgBadge org={group.org} />}
              title={group.org?.name ?? "No organization"}
              detail={group.items.length === 1 ? "1 server" : `${group.items.length} servers`}
            >
              <SettingsCard>{group.items.map(row)}</SettingsCard>
            </SettingsSection>
          ) : (
            <SettingsCard key="all">{group.items.map(row)}</SettingsCard>
          ),
        )}
        {machines.length > 0 && <ShareServersCard />}
        <Notes>
          <Note>Shared servers go down when the server sharing them is off.</Note>
          <Note>You can also ask your bot to add servers.</Note>
          <Note>
            <TailscaleGuideNote />
          </Note>
        </Notes>
      </div>

      <AddServerDialog
        open={adding}
        orgs={orgs}
        onClose={() => setAdding(false)}
        onAdded={(id, org) => {
          if (org) void linkWhenUp(id, org);
        }}
        onInstall={(line, name, org) => {
          setAdding(false);
          setInstalling({
            line,
            name: name || line.replace(/^ssh\s+/, ""),
            connect: async () => {
              const id = (await invoke<ServerInfo>("add_ssh_server", { line, name: name || null }, LOCAL)).id;
              if (org) void linkWhenUp(id, org);
              return id;
            },
          });
        }}
      />
      {installing && <ServerSetupDialog {...installing} onClose={() => setInstalling(null)} />}
      {pairing && <ConnectAssistantDialog server={pairing.id} name={pairing.name} onClose={() => setPairing(null)} />}
      {pairingPhone && (
        <PairPhoneDialog
          server={pairingPhone.id}
          name={pairingPhone.name}
          label={pairingPhone.label}
          onClose={() => setPairingPhone(null)}
        />
      )}
      {trusting?.server.ssh && (
        <HostKeyDialog
          line={trusting.server.ssh}
          fix={trusting.fix}
          onClose={() => setTrusting(null)}
          onTrusted={() => {
            const id = trusting.server.id;
            setTrusting(null);
            void invoke("set_server_on", { id, on: true }, LOCAL).catch(console.error);
          }}
        />
      )}
    </>
  );
}

/// A bot's own Cloud machine: awake or paused at its size, and its bot's
/// chat or delete from the menu, since the machine goes with the bot.
function BotMachineRow({ server }: { server: ServerInfo }) {
  const machine = server.cloudMachine;
  const awake = machine?.phase === "awake";
  const phase = machine ? machine.phase.charAt(0).toUpperCase() + machine.phase.slice(1) : null;
  return (
    <CardRow
      icon={
        <IconTile status={awake ? "connected" : "disconnected"}>
          <CloudIcon />
        </IconTile>
      }
      title={server.name}
      detail={phase && machine && <span className="tabular-nums">{`${phase} · ${sizeLabel(machine.size)}`}</span>}
    >
      <RowMenu name={server.name}>
        <DropdownMenuItem className="text-ui" onSelect={() => botAsks.emit({ server: server.id })}>
          Open chat
        </DropdownMenuItem>
        <DropdownMenuItem className="text-ui text-destructive" onSelect={() => botAsks.emit({ server: server.id, delete: true })}>
          Delete bot…
        </DropdownMenuItem>
      </RowMenu>
    </CardRow>
  );
}

type Sharing = { on: boolean; machines: { id: string; name: string }[] };

/// Whether a phone or Mac paired with this one reaches the servers above
/// through it (#847). One switch for the page, held by this machine: off by
/// default, since it hands this machine's token their reach.
function ShareServersCard() {
  const [on, setOn] = useState(false);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    void listen<Sharing>("machines_shared", ({ payload, server }) => {
      if (server === LOCAL) setOn(payload.on);
    }).then((off) => {
      if (!live) return off();
      unlisten = off;
      void invoke<Sharing>("share_machines", {}, LOCAL).then((now) => live && setOn(now.on));
    });
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  const toggle = (next: boolean) => {
    setOn(next);
    invoke<Sharing>("set_share_machines", { on: next }, LOCAL)
      .then((now) => setOn(now.on))
      .catch((e) => {
        setOn(!next);
        console.error(e);
      });
  };

  return (
    <SettingsCard>
      <CardRow
        icon={
          <IconTile>
            <ShareIcon />
          </IconTile>
        }
        title="Share servers"
        detail={`Phones and ${MACHINE}s that reach this ${MACHINE} get every server above through it`}
      >
        <Switch aria-label="Share servers" checked={on} onCheckedChange={toggle} />
      </CardRow>
    </SettingsCard>
  );
}

function OrgFilterMenu({
  orgs,
  value,
  onPick,
  onNew,
}: {
  orgs: LinkedOrg[];
  value: OrgFilter;
  onPick: (value: OrgFilter) => void;
  onNew: () => void;
}) {
  const picked = orgs.find((o) => o.id === value);
  const label = value === "all" ? "All organizations" : value === "none" ? "No organization" : picked?.name;
  const item = (key: OrgFilter, badge: ReactNode, text: string) => (
    <DropdownMenuItem key={key} onSelect={() => onPick(key)}>
      {badge}
      <span className="min-w-0 flex-1 truncate">{text}</span>
      {value === key && <Check className="size-3.5" />}
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="pr-2">
          {value !== "all" && <OrgBadge org={picked ?? null} />}
          {label}
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-48">
        {item("all", null, "All organizations")}
        {orgs.map((org) => item(org.id, <OrgBadge org={org} />, org.name))}
        {item("none", <OrgBadge org={null} />, "No organization")}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onNew}>
          <Plus className="size-3.5" />
          New organization
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/// What a row's ⋯ needs to move it between orgs or take it out of one.
type OrgMenu = {
  orgs: LinkedOrg[];
  current: LinkedOrg | null;
  onMove: (org: LinkedOrg | null) => void;
  onUnlink: () => void;
};

/// Move to, as a ⋯ item. Moving goes through the site's approve page,
/// opened with the org picked, since only a signed-in browser may put a
/// server in an org.
function MoveTo({ menu }: { menu: OrgMenu }) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>Move to</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-56">
        {menu.orgs.map((org) => {
          const here = org.id === menu.current?.id;
          return (
            <DropdownMenuItem key={org.id} disabled={here} className="group/org" onSelect={() => menu.onMove(org)}>
              <OrgBadge org={org} />
              <span className="min-w-0 flex-1 truncate">{org.name}</span>
              {here ? (
                <Check className="size-3.5" />
              ) : (
                <ExternalLink className="size-3.5 text-muted-foreground opacity-0 group-data-highlighted/org:opacity-100" />
              )}
            </DropdownMenuItem>
          );
        })}
        {menu.orgs.length === 0 && <DropdownMenuItem onSelect={() => menu.onMove(null)}>Pick on wainhq.com…</DropdownMenuItem>}
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-xs text-muted-foreground">Opens your account page in the browser to approve the move.</p>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

type Way = "relay" | "tailscale" | "opentunnel";
// Tailscale first: the row's order, Cancel then Tailscale then Wain relay.
// `opentunnel` is no pick of its own: only a server still on the old
// provider reports it, and the row then says so rather than Wain relay.
const WAYS: { value: Exclude<Way, "opentunnel">; label: string; Icon: (props: SVGProps<SVGSVGElement>) => React.JSX.Element }[] = [
  { value: "tailscale", label: "Tailscale", Icon: TailscaleIcon },
  { value: "relay", label: "Wain relay", Icon: RemoteIcon },
];
const wayLabel = (way: Way) => (way === "opentunnel" ? "OpenTunnel" : WAYS.find((w) => w.value === way)!.label);

/// The way a server's Remote access actually serves, where it says so —
/// else off its address's host, for one from before it said.
const wayOf = (remote: RemoteAccess): Way => {
  const transport = (remote as { transport?: string }).transport;
  if (transport === "tailscale" || transport === "relay" || transport === "opentunnel") return transport;
  if (remote.tailscale) return "tailscale";
  return remote.address?.includes(".opentunnel.xyz") ? "opentunnel" : "relay";
};

/// Remote and Connect a device: the same two controls on This Mac and on
/// every server that answers Remote access. Turning Remote on asks which way
/// in first, and turning it off asks too; either question takes over the
/// row's controls, so this hands back that as well as the controls. Picking
/// a way opens Pair a phone, since pairing one is what Remote is mostly
/// turned on for.
function useRemoteControls({
  server,
  connected,
  machine,
  onPair,
  reachedAt = null,
}: {
  server: ServerId;
  connected: boolean;
  machine: ServerKind | null;
  onPair: () => void;
  /// The address this app connects to the server by, where that is not SSH.
  reachedAt?: string | null;
}): { controls: ReactNode; takeover: ReactNode; line: ReactNode } {
  const [remote, setRemote] = useRemoteAccess(server, connected);
  const [picking, setPicking] = useState(false);
  const [confirmingOff, setConfirmingOff] = useState(false);
  // The way a switch asks about, before Remote comes on over it.
  const [switching, setSwitching] = useState<Way | null>(null);
  if (!connected || !remote) return { controls: null, takeover: null, line: null };
  // While off, the way last served on: the server keeps it for the next on.
  const way: Way = wayOf(remote);
  // A server from before Tailscale sends no `tailscale` and drops it from a
  // switch, so picking Tailscale there would start the relay instead.
  const speaksTailscale = (remote as Partial<RemoteAccess>).tailscale !== undefined;
  // Never on there, nothing can have connected, so a switch has nothing to warn of.
  const used = (remote as Partial<RemoteAccess>).used ?? true;
  // Reached through its own Remote address, turning Remote off withdraws the
  // only route in, and the saved setting keeps it off across restarts.
  const cutsOff = remote.on && !!reachedAt && !!remote.address && sameHost(reachedAt, remote.address);
  const turnOn = (to: Way) => {
    setRemote(true, to === "tailscale");
    onPair();
  };

  if (confirmingOff) {
    const keep = () => setConfirmingOff(false);
    return {
      controls: null,
      takeover: (
        <TurnOffInPlace
          onKeep={keep}
          onTurnOff={() => {
            keep();
            setRemote(false);
          }}
        />
      ),
      line: cutsOff ? <p>This drops Wain's connection to it.</p> : null,
    };
  }
  if (picking)
    return {
      controls: null,
      takeover: (
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          <Button autoFocus variant="ghost" size="sm" onClick={() => setPicking(false)}>
            Cancel
          </Button>
          {WAYS.filter((w) => w.value === "relay" || speaksTailscale).map(({ value, label, Icon }) => {
            const pick = () => {
              setPicking(false);
              if (value === way || !used) turnOn(value);
              else setSwitching(value);
            };
            return value === "tailscale" ? (
              <TailscaleChoice key={value} icon={<Icon />} machine={machine} onPick={pick} />
            ) : (
              <Button key={value} variant="outline" size="sm" className="pl-2" onClick={pick}>
                <Icon />
                {label}
              </Button>
            );
          })}
        </div>
      ),
      line: null,
    };
  return {
    controls: (
      <>
        <RowIconButton
          label="Remote"
          tip={remote.on ? wayLabel(way) : "Remote · Off"}
          pressed={remote.on}
          onClick={() => (remote.on ? setConfirmingOff(true) : setPicking(true))}
        >
          {remote.on && way === "tailscale" ? <TailscaleIcon /> : <RemoteIcon />}
        </RowIconButton>
        <RowIconButton label="Connect a device" onClick={onPair}>
          <PhoneIcon />
        </RowIconButton>
        <SwitchConfirm
          to={switching}
          from={way}
          onClose={() => setSwitching(null)}
          onSwitch={() => {
            if (switching) turnOn(switching);
            setSwitching(null);
          }}
        />
      </>
    ),
    takeover: null,
    line: null,
  };
}

/// Remote's own spot asking before it goes off: Cancel, then a red Turn off.
/// Escape, Cancel or a click anywhere else keeps it on.
function TurnOffInPlace({ onKeep, onTurnOff }: { onKeep: () => void; onTurnOff: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const keep = useRef(onKeep);
  keep.current = onKeep;
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) keep.current();
    };
    // Captured and prevented: Settings' own Escape listener sits on the
    // document too, registered first, and leaves the page on an unhandled one.
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      keep.current();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, []);
  return (
    <div ref={box} className="min-w-0">
      <CancelOrConfirm verb="Turn off Remote Access" autoFocus className="flex-wrap justify-end" onCancel={onKeep} onConfirm={onTurnOff} />
    </div>
  );
}

/// Asks before Remote comes on over the other way, whose address no device
/// paired over the last way knows. The server keeps no list of paired
/// devices, so this shows on every switch once Remote has been on there.
function SwitchConfirm({
  to,
  from,
  onClose,
  onSwitch,
}: {
  to: Way | null;
  /// The way devices last connected over.
  from: Way;
  onClose: () => void;
  onSwitch: () => void;
}) {
  return (
    <AlertDialog open={to !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Switch to {wayLabel(to ?? from)}?</AlertDialogTitle>
          <AlertDialogDescription>Devices connected over {wayLabel(from)} need the new QR or address.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onSwitch}>Switch</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/// "Remote over Wain relay" or "Remote over Tailscale" once Remote access has
/// its address, for the end of a row's line.
function useRemoteVia(server: ServerId, connected: boolean): string | null {
  const [remote] = useRemoteAccess(server, connected);
  return connected && remote?.on && remote.address ? `Remote over ${wayLabel(wayOf(remote))}` : null;
}

/// What Remote access is doing, while it is worth a line under the row:
/// starting, what Tailscale still wants, or why it is not answering.
function RemoteLine({ server, connected, machine }: { server: ServerId; connected: boolean; machine: ServerKind | null }) {
  const [remote] = useRemoteAccess(server, connected);
  if (!connected || !remote?.on) return null;
  if (remote.error) return <span className="text-destructive">{remote.error}</span>;
  if (remote.address) return null;
  // Keyed by the need, so a press still waiting on the last one leaves no spinner on the next.
  if (remote.tailscale && remote.need) return <TailscaleSetup key={remote.need.kind} need={remote.need} server={server} machine={machine} />;
  return (
    <span className="inline-flex items-center gap-1.5">
      <Spinner className="size-3" />
      {/* Tailscale serves in a moment; the relay's first start makes keys and a certificate. */}
      {remote.tailscale ? "Starting remote access" : "Starting remote access. The first time takes about 30 seconds."}
    </span>
  );
}

const STRIP_ICON =
  "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50";

function CopyIcon({ label, done, onClick }: { label: string; done: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} onClick={onClick} className={STRIP_ICON}>
      {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}

/// This machine's own server. No switch, no Rename, no Remove: it is the app
/// itself. Remote access is how a phone or another machine reaches it.
function ThisMacRow({
  link,
  linkError,
  menu,
  onCancelLink,
  onPair,
  confirming,
  onCancel,
  onConfirm,
  onAssistant,
}: {
  link: LinkState | undefined;
  linkError: string | null;
  menu: OrgMenu;
  onCancelLink: () => void;
  onPair: () => void;
  confirming: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onAssistant?: () => void;
}) {
  const server = useLocalServer();
  const connected = server?.status === "connected";
  const down = server?.status === "disconnected";
  const via = useRemoteVia(LOCAL, connected);
  const machine = server?.kind ?? DEVICE;
  const remote = useRemoteControls({ server: LOCAL, connected, machine, onPair });
  const detail = down ? (
    <span className="text-destructive">{server.error ?? `The server on this ${MACHINE} is not running.`}</span>
  ) : link?.pending ? (
    `Waiting for approval in the browser · ${link.pending.code}`
  ) : (
    [`This ${MACHINE}`, via].filter(Boolean).join(" · ")
  );
  return (
    <Row
      icon={
        <IconTile status={server?.status ?? "connected"}>
          <KindIcon kind={server?.kind ?? "mac"} />
        </IconTile>
      }
      name={server?.name && server.name !== serverName(LOCAL) ? server.name : `This ${MACHINE}`}
      chip={server?.name && server.name !== serverName(LOCAL) ? `This ${MACHINE}` : undefined}
      detail={detail}
      confirm={confirming ? { verb: "Unlink", onCancel, onConfirm } : null}
      takeover={remote.takeover}
      controls={
        <>
          {link?.pending && (
            <Button variant="ghost" size="sm" onClick={onCancelLink}>
              Cancel
            </Button>
          )}
          {remote.controls}
        </>
      }
      menu={
        connected ? (
          <>
            <MoveTo menu={menu} />
            {onAssistant && (
              <DropdownMenuItem className="whitespace-nowrap" onSelect={onAssistant}>
                Connect an assistant…
              </DropdownMenuItem>
            )}
            {menu.current && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={menu.onUnlink}>Unlink</DropdownMenuItem>
              </>
            )}
          </>
        ) : null
      }
    >
      {remote.line}
      <RemoteLine server={LOCAL} connected={connected} machine={machine} />
      {linkError && !link?.pending && <p>{linkError}</p>}
      {REMOTE_MCP && !down && <Assistants server={LOCAL} />}
    </Row>
  );
}

function RemoteRow({
  server,
  hidden,
  link,
  linkError,
  menu,
  onCancelLink,
  onTrust,
  onPair,
  update,
  onUpdate,
  onUpdateLine,
  onRetry,
  onRename,
  onCheckUpdate,
  onAssistant,
  confirming,
  warning,
  reading,
  onRemove,
  onCancel,
  onConfirm,
}: {
  server: ServerInfo;
  hidden: boolean;
  link: LinkState | undefined;
  linkError: string | null;
  menu: OrgMenu;
  onCancelLink: () => void;
  onTrust: (fix: TrustHost) => void;
  onPair: () => void;
  update: UpdateState;
  onUpdate: () => void;
  onUpdateLine: (next: UpdateState) => void;
  onRetry?: () => void;
  onRename: () => void;
  onCheckUpdate?: () => void;
  onAssistant?: () => void;
  confirming: "Remove" | "Unlink" | null;
  warning: string | null;
  reading: boolean;
  onRemove: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const connected = server.status === "connected";
  const via = useRemoteVia(server.id, connected);
  const remote = useRemoteControls({ server: server.id, connected, machine: server.kind, onPair, reachedAt: server.ssh ? null : server.url });
  const failure = failureOf(server);
  const state = stateOf(server);
  const detail = link?.pending ? (
    `Waiting for approval in the browser · ${link.pending.code}`
  ) : failure ? (
    failure
  ) : (
    <span>
      <Via server={server} />
      {state && <> · {state}</>}
      {via && <> · {via}</>}
    </span>
  );
  // A newer release on its channel: one press updates it. Another Mac's
  // Wain.app follows that app's updater, so its line says so instead.
  const offer = connected && server.latest && !server.app && !server.restarting;
  return (
    <Row
      hidden={hidden}
      icon={
        <IconTile status={server.on ? server.status : null} dim={!server.on || server.status === "disconnected"}>
          <KindIcon kind={server.kind} />
        </IconTile>
      }
      name={server.name}
      dim={!server.on}
      detail={detail}
      fix={server.fix}
      onTrust={onTrust}
      onNewAddress={(url) => invoke("set_server_address", { id: server.id, url: splitConnectLine(url).url }, LOCAL)}
      confirm={confirming ? { verb: confirming, onCancel, onConfirm, busy: reading, warning } : null}
      takeover={remote.takeover}
      controls={
        <>
          {link?.pending && (
            <Button variant="ghost" size="sm" onClick={onCancelLink}>
              Cancel
            </Button>
          )}
          {offer && (
            <Button
              variant="ghost"
              size="sm"
              disabled={update.busy}
              onClick={onUpdate}
              aria-label={`Update to ${server.latest}`}
              className="bg-accent-mention/15 pl-2 text-accent-mention hover:bg-accent-mention/25 hover:text-accent-mention dark:hover:bg-accent-mention/25"
            >
              {update.busy ? <Spinner className="size-3.5" /> : <ArrowUpFromLine />}
              {server.latest}
            </Button>
          )}
          {server.boat?.phase === "stopped" && (
            <Button variant="outline" size="sm" onClick={() => void resumeBoat(server.id).catch(console.error)}>
              Resume
            </Button>
          )}
          {onRetry && (
            <Button variant="outline" size="sm" onClick={onRetry}>
              Try again
            </Button>
          )}
          {remote.controls}
        </>
      }
      menu={
        <>
          <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>
          {connected && <MoveTo menu={menu} />}
          {onAssistant && (
            <DropdownMenuItem className="whitespace-nowrap" onSelect={onAssistant}>
              Connect an assistant…
            </DropdownMenuItem>
          )}
          {onCheckUpdate && <DropdownMenuItem onSelect={onCheckUpdate}>Check for updates</DropdownMenuItem>}
          <DropdownMenuItem
            onSelect={() => void invoke("set_server_beta", { id: server.id, beta: !server.beta }, LOCAL).catch(console.error)}
          >
            {server.beta ? "Leave beta" : "Join beta"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {connected && menu.current && <DropdownMenuItem onSelect={menu.onUnlink}>Unlink</DropdownMenuItem>}
          <DropdownMenuItem variant="destructive" onSelect={onRemove}>
            Remove
          </DropdownMenuItem>
        </>
      }
      toggle={{
        on: server.on,
        onChange: (on) => void invoke("set_server_on", { id: server.id, on }, LOCAL).catch(console.error),
      }}
    >
      {remote.line}
      {failure && server.error === TAILNET_ONLY && <p>{TAILNET_ONLY}</p>}
      <RemoteLine server={server.id} connected={connected} machine={server.kind} />
      {showsUpdate(server, update) && <UpdateLine server={server} state={update} onChange={onUpdateLine} />}
      {linkError && !link?.pending && <p>{linkError}</p>}
      {REMOTE_MCP && connected && <Assistants server={server.id} />}
    </Row>
  );
}

/// One server's row: its tile, name and how it connects, then its controls,
/// ⋯ and switch. Lines that need the row's width go under it.
function Row({
  hidden = false,
  icon,
  name,
  chip,
  dim = false,
  detail,
  fix = null,
  onTrust,
  onNewAddress,
  controls,
  menu,
  toggle,
  confirm,
  takeover = null,
  children,
}: {
  /// Kept for its height while a field is drawn over it.
  hidden?: boolean;
  icon: ReactNode;
  name: string;
  /// Beside the name: "This Mac".
  chip?: string;
  /// Switched off: the name and icon step back.
  dim?: boolean;
  detail: ReactNode;
  fix?: Fix | null;
  onTrust?: (fix: TrustHost) => void;
  /// The tunnel's new address, for a row whose old one is gone.
  onNewAddress?: (url: string) => Promise<void>;
  controls?: ReactNode;
  /// The ⋯ menu's items, or nothing for no ⋯.
  menu?: ReactNode;
  /// Absent for This Mac, which is the app itself and cannot be turned off.
  toggle?: { on: boolean; onChange: (on: boolean) => void };
  /// The question a ⋯ item asked, answered in the row in place of its controls.
  confirm?: { verb: string; onCancel: () => void; onConfirm: () => void; busy?: boolean; warning?: string | null } | null;
  /// A question Remote asks in the row, drawn in place of its controls, ⋯ and switch.
  takeover?: ReactNode;
  /// Drawn under the row. A child may draw nothing, which `empty:` hides.
  children?: ReactNode;
}) {
  return (
    // Opacity, not `invisible`: visibility is inherited, and `Button`'s
    // `transition-all` animates it, so the buttons lingered a beat after the
    // rest of the row was gone. `inert` keeps them out of Tab meanwhile.
    <CardRow
      className={cn(hidden && "opacity-0")}
      inert={hidden}
      wrap={!confirm && !!takeover}
      icon={icon}
      title={
        <>
          <span className="truncate">{name}</span>
          {chip && <TitleChip>{chip}</TitleChip>}
        </>
      }
      dim={dim}
      detail={
        (detail || fix) && (
          <>
            {detail}
            {fix?.kind === "copy" && <CommandChip command={fix.command} />}
            {fix?.kind === "trust_host" && (
              <Button variant="secondary" size="sm" onClick={() => onTrust?.(fix)}>
                Check the host key
              </Button>
            )}
            {fix?.kind === "new_address" && onNewAddress && <NewAddressField onSave={onNewAddress} />}
          </>
        )
      }
      below={
        <>
          {confirm?.warning && <p>{confirm.warning}</p>}
          {children}
        </>
      }
    >
      {confirm ? (
        // Asked in the row, the transcription models' own reading: a modal
        // is more than forgetting an address is worth.
        <CancelOrConfirm verb={confirm.verb} onConfirm={confirm.onConfirm} onCancel={confirm.onCancel} busy={confirm.busy} autoFocus />
      ) : takeover ? (
        takeover
      ) : (
        <>
          {controls}
          {menu && <RowMenu name={name}>{menu}</RowMenu>}
          {toggle ? (
            <Switch className="ml-1" aria-label={`Connect to ${name}`} checked={toggle.on} onCheckedChange={toggle.onChange} />
          ) : (
            // This Mac has no switch; the space keeps its controls in line with the rows under it.
            <span aria-hidden className="ml-1 w-8" />
          )}
        </>
      )}
    </CardRow>
  );
}

/// A row's ⋯. Items that put focus somewhere new — the name field, an in-row
/// question — would have it taken straight back by the menu returning focus
/// to ⋯ as it closes, so the menu never returns it.
export function RowMenu({ name, children }: { name: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`${name} options`} className="rounded-md text-muted-foreground hover:text-foreground">
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44" onCloseAutoFocus={(e) => e.preventDefault()}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/// Where one server's update has got to on this page, held by the list: a
/// check started from the row's ⋯ answers on the line below it.
type UpdateState = { checking?: boolean; busy?: boolean; asking?: boolean; said?: string };

/// Whether a server's row draws its update line at all, so a row with
/// nothing to say keeps its height. An offer on its own is the row's chip.
function showsUpdate(server: ServerInfo, state: UpdateState): boolean {
  if (state.checking || state.said) return true;
  return server.status === "connected" && (server.restarting || (server.latest !== null && server.app));
}

/// A remote server's update, on its own line under the row: a check and its
/// answer, another Mac's Wain.app being behind, then Restart now once the new
/// one landed and the server waits on its agents.
function UpdateLine({
  server,
  state,
  onChange,
}: {
  server: ServerInfo;
  state: UpdateState;
  onChange: (next: UpdateState) => void;
}) {
  const connected = server.status === "connected";
  // One line, the buttons' height, whatever it says: a check, its answer and
  // the offer it finds all land in the same place, so the list never moves.
  // A sentence of the reader's own action outranks the standing label.
  const label = (fallback: string) => <span className="min-w-0 flex-1">{state.said ?? fallback}</span>;
  let line: ReactNode;
  if (state.checking) {
    line = (
      <>
        <Spinner className="size-3.5" />
        {label("Checking for updates…")}
      </>
    );
  } else if (connected && server.restarting) {
    line = (
      <>
        {label("Updated. Restarts once its agents finish.")}
        {state.asking ? (
          <CancelOrConfirm
            verb="Restart"
            autoFocus
            onCancel={() => onChange({ asking: false })}
            onConfirm={() => {
              onChange({ asking: false });
              void invoke("restart_server_now", { server: server.id }, LOCAL).catch((e) => onChange({ said: String(e) }));
            }}
          >
            <span>Stops running agents.</span>
          </CancelOrConfirm>
        ) : (
          <Button variant="ghost" size="sm" onClick={() => onChange({ asking: true, said: undefined })}>
            <RotateCw className="size-3.5" />
            Restart now
          </Button>
        )}
      </>
    );
  } else if (connected && server.latest && server.app) {
    // Another machine's Wain app serves this, so only that app's updater moves it.
    line = (
      <>
        {label(`v${server.latest} is out · update Wain on that ${MACHINE}`)}
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            void invoke("ignore_server_update", { id: server.id, version: server.latest }, LOCAL).catch(console.error)
          }
        >
          Ignore
        </Button>
      </>
    );
  } else {
    line = label("");
  }

  return <div className="flex min-h-7 items-center gap-1.5">{line}</div>;
}

/// The assistants signed in to one server's `/mcp` (#858), each with Sign
/// out. Draws nothing while there are none, and nothing for a server from
/// before MCP, which answers `unknown command`.
function Assistants({ server }: { server: string }) {
  const [list, setList] = useState<AssistantSummary[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    const load = () =>
      void invoke<AssistantSummary[]>("mcp_assistants", {}, server)
        .then((now) => live && setList(now))
        .catch(() => live && setList([]));
    void listen("mcp_assistants_changed", ({ server: from }) => {
      if (from === server) load();
    }).then((off) => {
      if (!live) return off();
      unlisten = off;
      load();
    });
    return () => {
      live = false;
      unlisten?.();
    };
  }, [server]);

  if (list.length === 0) return null;
  return (
    <div className="flex flex-col">
      {list.map((assistant) => (
        <div key={assistant.id} className="flex min-h-7 items-center gap-2">
          <Bot aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate text-ui">
            {assistant.name}
            <span className="text-muted-foreground">
              {assistant.access === "read" ? " · Read only" : ""} · Used {relativeTime(assistant.lastUsed)}
            </span>
          </span>
          {confirming === assistant.id ? (
            <CancelOrConfirm
              verb="Sign out"
              autoFocus
              onCancel={() => setConfirming(null)}
              onConfirm={() => {
                setConfirming(null);
                void invoke<AssistantSummary[]>("mcp_revoke", { id: assistant.id }, server)
                  .then(setList)
                  .catch(console.error);
              }}
            />
          ) : (
            <Button variant="ghost" size="sm" onClick={() => setConfirming(assistant.id)}>
              Sign out
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

/// An assistant's way in: the MCP URL to add as a custom connector and a
/// one-time code for its sign-in page. The code is minted by the server and
/// held only while this is open. Asking turns Remote access on, since an
/// assistant's cloud reaches nothing else.
function ConnectAssistantDialog({ server, name, onClose }: { server: string; name: string; onClose: () => void }) {
  const [readOnly, setReadOnly] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Who signed in while this was open: the code on screen is spent by then.
  const [connected, setConnected] = useState<string | null>(null);
  const [copied, copy] = useCopied<"url" | "code">();
  // The code on screen, which a re-mint for the other access retires: a
  // full-access code left good after switching to read-only is a way round it.
  const shown = useRef<string | null>(null);

  useEffect(() => {
    let live = true;
    setPairing(null);
    setError(null);
    void invoke<Pairing>("mcp_pair", { readOnly, replaces: shown.current }, server)
      .then((next) => {
        if (!live) return;
        shown.current = next.code;
        setPairing(next);
      })
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [server, readOnly]);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    let before: Set<string> | null = null;
    const list = () => invoke<AssistantSummary[]>("mcp_assistants", {}, server).catch(() => []);
    void list().then((now) => (before = new Set(now.map((a) => a.id))));
    void listen("mcp_assistants_changed", ({ server: from }) => {
      if (from !== server || !before) return;
      const known = before;
      void list().then((now) => {
        const fresh = now.find((a) => !known.has(a.id));
        if (live && fresh) setConnected(fresh.name);
      });
    }).then((off) => {
      if (!live) return off();
      unlisten = off;
    });
    return () => {
      live = false;
      unlisten?.();
    };
  }, [server]);

  if (connected) {
    return (
      <Dialog open onOpenChange={(next) => !next && onClose()}>
        <DialogContent className="grid-cols-[minmax(0,1fr)]">
          <DialogHeader>
            <DialogTitle>{connected} is connected</DialogTitle>
            <DialogDescription>
              It can work with sessions on {name} now. Sign it out from the server's row any time.
            </DialogDescription>
          </DialogHeader>
          <Button className="justify-self-end" onClick={onClose}>
            Done
          </Button>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>Connect an assistant</DialogTitle>
          <DialogDescription>
            Start and follow sessions on {name} from Grok, Claude or ChatGPT. Add a custom connector with this URL, and
            enter the code when it asks you to sign in.
          </DialogDescription>
        </DialogHeader>
        {pairing ? (
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex h-8 w-full min-w-0 items-center rounded-md border border-border dark:border-input">
              <code className="flex-1 truncate pl-3 font-mono text-code text-foreground">{pairing.url}</code>
              <CopyIcon label="Copy URL" done={copied === "url"} onClick={() => void copy(pairing.url, "url")} />
            </div>
            <div className="flex items-center justify-between rounded-md border border-border px-3 py-2 dark:border-input">
              <code className="font-mono text-lg font-semibold tracking-widest">{pairing.code}</code>
              <CopyIcon label="Copy code" done={copied === "code"} onClick={() => void copy(pairing.code, "code")} />
            </div>
            <p className="text-ui text-muted-foreground">
              Good once, for {Math.round(pairing.expiresInSecs / 60)} minutes. Stopping remote access cuts every
              assistant off.
            </p>
          </div>
        ) : error ? (
          <p className="text-ui text-destructive">{error}</p>
        ) : (
          <span className="flex items-center gap-2 text-ui text-muted-foreground">
            <Spinner className="size-3" />
            Getting a code. Turning on remote access takes about 30 seconds the first time.
          </span>
        )}
        <div className="flex items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="text-ui font-medium">Read only</span>
            <span className="text-ui text-muted-foreground">It can list and read sessions, never start or change them.</span>
          </div>
          <Switch aria-label="Read only" checked={readOnly} onCheckedChange={setReadOnly} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/// `wain tunnel` prints the address and the token as one line, so a paste of
/// it fills both fields. Anything else is an address alone.
function splitConnectLine(text: string): { url: string; token?: string } {
  const [url, token, ...rest] = text.trim().split(/\s+/);
  if (!rest.length && token && /^[0-9a-f]{64}$/i.test(token)) return { url, token };
  return { url: text };
}

/// The row's own question once a tunnel restarted: the token is kept, so the
/// new address is all it needs. A pasted connect line is taken whole.
function NewAddressField({ onSave }: { onSave: (url: string) => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSave(url);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={save} className="flex flex-col gap-1.5">
      <div className="flex gap-1.5">
        <Input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="wss://….relay.wainhq.com"
          aria-label="New address"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <Button type="submit" variant="secondary" size="sm" disabled={busy || !url.trim()}>
          {busy ? "Connecting…" : "Connect"}
        </Button>
      </div>
      {error && <p className="text-ui text-destructive">{error}</p>}
    </form>
  );
}

/// A rejected `add_ssh_server` carries a `Failure`; anything else is a string.
function asFailure(err: unknown): Failure {
  if (err && typeof err === "object" && "message" in err) return err as Failure;
  return { message: String(err), fix: null };
}

/// Two ways in. The SSH line is the one a reader already has: the app logs in
/// with it, forwards the server's port, reads its token and starts it if it is
/// stopped. Address and token is for a server reached some other way.
function AddServerDialog({
  open,
  orgs,
  onClose,
  onAdded,
  onInstall,
}: {
  open: boolean;
  /// The orgs a new server can go in. None, and the dialog asks nothing.
  orgs: LinkedOrg[];
  onClose: () => void;
  /// Added, and to be linked to `org` once it answers.
  onAdded: (id: string, org: LinkedOrg | null) => void;
  /// Reached Wain's absence over a working login: set it up there.
  onInstall: (line: string, name: string, org: LinkedOrg | null) => void;
}) {
  const [orgId, setOrgId] = useState(() => localStorage.getItem(LAST_ORG));
  const org = orgId === NO_ORG ? null : (orgs.find((o) => o.id === orgId) ?? orgs[0] ?? null);
  const pickOrg = (id: string) => {
    setOrgId(id);
    localStorage.setItem(LAST_ORG, id);
  };
  const [viaSsh, setViaSsh] = useState(true);
  const [line, setLine] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<Stage | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [trusting, setTrusting] = useState<TrustHost | null>(null);
  // Pressing Add starts the setup, and from then on only the buttons leave.
  const [started, setStarted] = useState(false);
  // Which add the dialog is waiting on. Leaving bumps it, so an add that
  // answers after Cancel writes nothing and opens nothing.
  const run = useRef(0);
  // That add's name on the Rust side, so Cancel stops it and no other: the
  // `wain` CLI adds servers through the same commands.
  const ticket = useRef<string | null>(null);

  useEffect(() => {
    if (!busy || !viaSsh) return;
    let unlisten: (() => void) | undefined;
    let live = true;
    void listen<Stage>("server_adding", ({ payload, server }) => {
      if (server === LOCAL) setStage(payload);
    }).then((off) => (live ? (unlisten = off) : off()));
    return () => {
      live = false;
      unlisten?.();
    };
  }, [busy, viaSsh]);

  /// `leaving` is the reader walking away, by Cancel or a dismissal, rather
  /// than the add finishing: an add still out is stopped, where it used to
  /// run on and add the server after the dialog had gone.
  const close = (leaving = false) => {
    run.current += 1;
    if (leaving && busy && ticket.current) {
      void invoke("cancel_add_server", { ticket: ticket.current }, LOCAL).catch(() => undefined);
    }
    setLine("");
    setUrl("");
    setToken("");
    setName("");
    setFailure(null);
    setViaSsh(true);
    setStarted(false);
    onClose();
  };

  const add = async () => {
    const mine = (run.current += 1);
    const id = crypto.randomUUID();
    ticket.current = id;
    setStarted(true);
    setBusy(true);
    setStage(null);
    setFailure(null);
    try {
      const added = viaSsh
        ? await invoke<ServerInfo>("add_ssh_server", { line, name: name.trim() || null, ticket: id }, LOCAL)
        : await invoke<ServerInfo>("add_server", { url, token, name: name.trim() || null, ticket: id }, LOCAL);
      if (run.current === mine) {
        onAdded(added.id, org);
        close();
      }
    } catch (err) {
      if (run.current !== mine) return;
      const failed = asFailure(err);
      if (failed.fix?.kind === "install") {
        const [l, n] = [line.trim(), name.trim()];
        close();
        onInstall(l, n, org);
        return;
      }
      setFailure(failed);
      if (failed.fix?.kind === "trust_host") setTrusting(failed.fix);
    } finally {
      setBusy(false);
      setStage(null);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void add();
  };

  const ready = viaSsh ? line.trim() : url.trim() && token.trim();

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close(true)}>
      <DialogContent className="grid-cols-[minmax(0,1fr)]" showClose={!started} dismissible={!started}>
        <DialogHeader>
          <DialogTitle>Add server</DialogTitle>
          <DialogDescription>
            {viaSsh
              ? "Run sessions on a machine you can SSH into. Wain uses your existing key."
              : "Connect by the address wain tunnel prints, or any running wain serve."}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-3">
          {viaSsh ? (
            <Field label="SSH" hint="The line you log in with. -p and ~/.ssh/config names work.">
              <Input
                value={line}
                onChange={(e) => setLine(e.target.value)}
                placeholder="ssh root@203.0.113.7"
                autoFocus
                required
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
            </Field>
          ) : (
            <>
              <Field label="Address" hint="Paste wain tunnel's whole line and the token fills in too.">
                <Input
                  value={url}
                  onChange={(e) => {
                    const pasted = splitConnectLine(e.target.value);
                    setUrl(pasted.url);
                    if (pasted.token) setToken(pasted.token);
                  }}
                  placeholder="wss://….relay.wainhq.com"
                  autoFocus
                  required
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                />
              </Field>
              <Field label="Token" hint="In serve-token, in the server's Wain directory.">
                <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} required />
              </Field>
            </>
          )}
          <Field label="Name" hint="Optional. Names this server in a session's tab and after its projects.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="vps" />
          </Field>
          {orgs.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-ui font-medium">Organization</span>
              <OrgPicker orgs={orgs} value={org} onPick={pickOrg} />
            </div>
          )}
          {failure && (
            <div className="flex flex-col items-start gap-1.5">
              <p className="text-ui text-destructive">{failure.message}</p>
              {failure.fix?.kind === "copy" && <CommandChip command={failure.fix.command} />}
              {failure.fix?.kind === "trust_host" && (
                <Button type="button" variant="secondary" size="sm" onClick={() => setTrusting(failure.fix as TrustHost)}>
                  Check the host key
                </Button>
              )}
            </div>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="-ml-2 self-start text-muted-foreground"
            disabled={busy}
            onClick={() => {
              setViaSsh(!viaSsh);
              setFailure(null);
            }}
          >
            {viaSsh ? "Use an address and token instead" : "Use an SSH login instead"}
          </Button>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => close(true)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !ready}>
              {busy ? (stage ? STAGE_LABELS[stage] : "Connecting…") : failure ? "Try again" : "Add"}
            </Button>
          </div>
        </form>
      </DialogContent>
      {trusting && (
        <HostKeyDialog
          line={line}
          fix={trusting}
          onClose={() => setTrusting(null)}
          onTrusted={() => {
            setTrusting(null);
            void add();
          }}
        />
      )}
    </Dialog>
  );
}

/// The org Add server put its last server in, which the next one starts on.
const LAST_ORG = "wain.addServerOrg";
/// Kept under `LAST_ORG` for "No organization", which no org's id can be.
const NO_ORG = "none";

/// The orgs a new server can go in, and none.
function OrgPicker({ orgs, value, onPick }: { orgs: LinkedOrg[]; value: LinkedOrg | null; onPick: (id: string) => void }) {
  const item = (id: string, org: LinkedOrg | null) => (
    <DropdownMenuItem key={id} onSelect={() => onPick(id)}>
      <OrgBadge org={org} />
      <span className="min-w-0 flex-1 truncate">{org?.name ?? "No organization"}</span>
      {(value?.id ?? NO_ORG) === id && <Check className="size-3.5" />}
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" className="justify-start">
          <OrgBadge org={value} />
          <span className="min-w-0 flex-1 truncate text-left">{value?.name ?? "No organization"}</span>
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width)">
        {orgs.map((org) => item(org.id, org))}
        <DropdownMenuSeparator />
        {item(NO_ORG, null)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/// The question `ssh` asks the first time it meets a server, asked here since
/// the app's `ssh` never stops on a prompt. Yes files the key in known_hosts
/// the way ssh would; from then on ssh itself refuses any other key.
function HostKeyDialog({
  line,
  fix,
  onClose,
  onTrusted,
}: {
  line: string;
  fix: TrustHost;
  onClose: () => void;
  onTrusted: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyFile = `/etc/ssh/ssh_host_${fix.keyType.toLowerCase()}_key.pub`;

  const trust = async () => {
    setBusy(true);
    setError(null);
    try {
      await invoke("trust_host_key", { line, fingerprint: fix.fingerprint }, LOCAL);
      onTrusted();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open>
      <DialogContent className="grid-cols-[minmax(0,1fr)]" showClose={false} dismissible={false}>
        <DialogHeader>
          <DialogTitle>Is this the right server?</DialogTitle>
          <DialogDescription>
            This {MACHINE} has never connected to {fix.host}. Its {fix.keyType} key fingerprint is:
          </DialogDescription>
        </DialogHeader>
        <code className="rounded-md border border-border px-2 py-1.5 font-mono text-code break-all dark:border-input">
          {fix.fingerprint}
        </code>
        <p className="text-ui text-muted-foreground">
          To check it, run this on the server and compare:
        </p>
        <CommandChip command={`ssh-keygen -lf ${keyFile}`} />
        {error && <p className="text-ui text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" disabled={busy} onClick={() => void trust()} autoFocus>
            {busy ? "Saving…" : "Trust and connect"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-ui font-medium">{label}</span>
      {children}
      {hint && <span className="text-ui text-muted-foreground">{hint}</span>}
    </label>
  );
}
