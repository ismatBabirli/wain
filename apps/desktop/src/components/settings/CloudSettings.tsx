import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowUpRight, Check, ChevronDown, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { AccountsSection } from "@/components/settings/CloudAccounts";
import { BotsSection } from "@/components/settings/CloudBots";
import { PlanSection, UsageSection } from "@/components/settings/CloudBilling";
import { ProjectPage, ProjectsSection } from "@/components/settings/CloudProjects";
import SettingsHeaderAction from "@/components/settings/headerAction";
import { AddRow, CardRow, IconTile, Note, Notes, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import OrgBadge from "@/components/OrgBadge";
import { RowMenu } from "@/components/settings/ServersSettings";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import Spinner from "@/components/ui/spinner";
import { FolderIcon, OrganizationIcon, UserIcon } from "@/components/WainIcons";
import { CLOUD_ORG_KEY, type BillingSummary } from "@/lib/cloudBilling";
import {
  ownerLine,
  reachLine,
  type CloudOrg,
  type CloudOrgs,
  type GithubCard,
  type GithubOwner,
  type GithubRepos,
} from "@/lib/cloudGithub";
import { takeCloudProject } from "@/lib/cloudProjects";
import { invoke, LOCAL } from "@/lib/transport";

const PICKED = CLOUD_ORG_KEY;

const open = (url: string) => void openUrl(url).catch(console.error);

/// Settings → Cloud (#254, #255): an org picker in the title row, the org's
/// plan and the month's usage, and its GitHub card — the reader's own GitHub
/// account, each GitHub owner the org holds, Connect GitHub — then its
/// projects (#259). Everything is
/// asked of wainhq.com through This Mac's server, which holds the sign-in.
/// Drawn to the "Cloud 1 · GitHub" and "Cloud 2 · Plans and spend" boards in
/// Paper ("Wain — Design System" › Desktop). Settings lists the tab only for a
/// signed-in account Cloud is open to, so `orgs` is always one.
export default function CloudSettings({ orgs, onRefresh }: { orgs: CloudOrgs; onRefresh: () => void }) {
  const [picked, setPicked] = useState(() => localStorage.getItem(PICKED));
  const [card, setCard] = useState<(GithubCard & { org: string }) | null>(null);
  const [billing, setBilling] = useState<(BillingSummary & { org: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The project whose setup page is open, if one is; the composer's Set up
  // asks for one through `requestCloudProject` before it opens Settings.
  const [opened, setOpened] = useState<{ org: string; id: string; repo: string } | null>(() => {
    const asked = takeCloudProject();
    if (!asked) return null;
    localStorage.setItem(PICKED, asked.org);
    return { org: asked.org, id: asked.project, repo: "" };
  });

  const org = orgs.orgs.find((o) => o.id === (opened?.org ?? picked)) ?? orgs.orgs[0] ?? null;

  // Every fresh `cloud_orgs` answer reads the card again too: that read is the
  // page's clock, each minute, on focus and after a disconnect.
  useEffect(() => {
    if (!org) return;
    let live = true;
    invoke<GithubCard>("cloud_github", { org: org.id }, LOCAL)
      .then((c) => {
        if (!live) return;
        setCard({ ...c, org: org.id });
        setError(null);
      })
      .catch((e) => live && setError(String(e)));
    // A failed read draws no plan rather than an error: the GitHub card's
    // refusal sentences speak for GitHub, and a blip keeps the last answer.
    invoke<BillingSummary>("cloud_billing", { org: org.id }, LOCAL)
      .then((b) => live && setBilling({ ...b, org: org.id }))
      .catch(console.error);
    return () => {
      live = false;
    };
  }, [org?.id, orgs]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (id: string) => {
    localStorage.setItem(PICKED, id);
    setPicked(id);
    setOpened(null);
    setError(null);
  };

  if (!org) {
    return (
      <EmptyCard icon={<OrganizationIcon />} text="Cloud belongs to an organization.">
        <Button onClick={() => open(orgs.createOrgUrl)}>Create organization</Button>
      </EmptyCard>
    );
  }
  if (opened?.org === org.id) {
    return (
      <ProjectPage
        key={opened.id}
        org={org}
        site={orgs.siteUrl}
        id={opened.id}
        repo={opened.repo}
        onBack={() => {
          // The composer's Set up may have opened another org's project.
          setPicked(opened.org);
          setOpened(null);
        }}
      />
    );
  }
  const shown = card?.org === org.id ? card : null;
  const plan = billing?.org === org.id ? billing : null;
  return (
    <>
      <SettingsHeaderAction>
        <OrgPicker orgs={orgs.orgs} value={org} onPick={pick} />
      </SettingsHeaderAction>
      {plan && <PlanSection summary={plan} site={orgs.siteUrl} slug={org.slug} />}
      {plan?.usage && plan.usage.totalCents > 0 && <UsageSection usage={plan.usage} />}
      <BotsSection org={org} clock={orgs} />
      <SettingsSection title="GitHub">
        {shown ? (
          <GithubRows card={shown} org={org} orgs={orgs} onChanged={onRefresh} onError={setError} />
        ) : (
          <SettingsCard className="items-center py-6">{!error && <Spinner />}</SettingsCard>
        )}
      </SettingsSection>
      {error && <Failure text={error} />}
      <AccountsSection orgName={org.name} />
      <ProjectsSection org={org} clock={orgs} onOpen={(p) => setOpened({ org: org.id, ...p })} />
      <Notes>
        <Note>Machines are billed only while awake. They pause after 10 idle minutes.</Note>
      </Notes>
    </>
  );
}

function Failure({ text }: { text: string }) {
  return <p className="px-0.5 text-ui text-destructive">{text}</p>;
}

/// The page's one card when there is nothing to list: an icon, a line, a button.
function EmptyCard({ icon, text, children }: { icon: ReactNode; text: string; children?: ReactNode }) {
  return (
    <SettingsCard className="items-center gap-3.5 px-6 pt-10 pb-8">
      <span className="flex size-10 items-center justify-center rounded-lg bg-card ring-1 ring-hairline dark:bg-veil-strong [&>svg]:size-[22px]">
        {icon}
      </span>
      <p className="text-center text-ui leading-4 font-medium">{text}</p>
      {children}
    </SettingsCard>
  );
}

/// Which Wain org the page shows, by the badge the Servers page draws.
function OrgPicker({ orgs, value, onPick }: { orgs: CloudOrg[]; value: CloudOrg; onPick: (id: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="ml-auto pr-2" aria-label={`Organization: ${value.name}`}>
          <OrgBadge org={value} />
          {value.name}
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-52">
        {orgs.map((org) => (
          <DropdownMenuItem key={org.id} onSelect={() => onPick(org.id)}>
            <OrgBadge org={org} />
            <span className="min-w-0 flex-1 truncate">{org.name}</span>
            {org.id === value.id && <Check className="size-3.5" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function GithubRows({
  card,
  org,
  orgs,
  onChanged,
  onError,
}: {
  card: GithubCard;
  org: CloudOrg;
  orgs: CloudOrgs;
  onChanged: () => void;
  onError: (error: string) => void;
}) {
  const [showing, setShowing] = useState<GithubOwner | null>(null);
  const [leaving, setLeaving] = useState<GithubOwner | null>(null);
  const { account, canManage } = card;
  const connect = () =>
    void invoke<{ url: string }>("cloud_github_connect", { org: org.id }, LOCAL)
      .then(({ url }) => open(url))
      .catch((e) => onError(String(e)));

  return (
    <SettingsCard>
      <CardRow
        icon={
          <IconTile status={account ? "connected" : "disconnected"}>
            <UserIcon />
          </IconTile>
        }
        title="Your GitHub account"
        detail={account ? (account.login ? `Linked as ${account.login}` : "Linked") : "Not linked"}
      >
        {/* No "Link another account": the site has no way to swap a linked account yet. */}
        {account ? (
          account.login && (
            <RowMenu name="Your GitHub account">
              <DropdownMenuItem onSelect={() => open(`https://github.com/${account.login}`)}>Open on GitHub</DropdownMenuItem>
            </RowMenu>
          )
        ) : (
          <Button size="sm" onClick={() => open(orgs.linkGithubUrl)}>
            Link GitHub
          </Button>
        )}
      </CardRow>
      {card.owners.map((owner) => {
        const connected = owner.state === "connected";
        return (
          <CardRow
            key={owner.id}
            icon={<OwnerTile login={owner.login} />}
            title={owner.login}
            detail={connected ? ownerLine(owner) : <span className="text-destructive">Not connected</span>}
          >
            {!connected && canManage && (
              <Button variant="outline" size="sm" onClick={connect}>
                Connect again
              </Button>
            )}
            {(owner.manageUrl || connected || canManage) && (
              <RowMenu name={owner.login}>
                {owner.manageUrl && (
                  <DropdownMenuItem onSelect={() => open(owner.manageUrl!)}>
                    <span className="flex-1">Manage on GitHub</span>
                    <ArrowUpRight className="size-3 text-muted-foreground" />
                  </DropdownMenuItem>
                )}
                {connected && <DropdownMenuItem onSelect={() => setShowing(owner)}>Show repositories</DropdownMenuItem>}
                {canManage && (
                  <>
                    {(owner.manageUrl || connected) && <DropdownMenuSeparator />}
                    <DropdownMenuItem variant="destructive" onSelect={() => setLeaving(owner)}>
                      Disconnect
                    </DropdownMenuItem>
                  </>
                )}
              </RowMenu>
            )}
          </CardRow>
        );
      })}
      {canManage && (
        <AddRow
          label="Connect GitHub"
          onClick={connect}
          disabled={!account}
          tip={account ? undefined : "Link your GitHub account first."}
        />
      )}
      {showing && <ReposDialog org={org} owner={showing} onClose={() => setShowing(null)} />}
      {leaving && (
        <DisconnectDialog
          org={org}
          owner={leaving}
          onClose={() => setLeaving(null)}
          onDone={onChanged}
        />
      )}
    </SettingsCard>
  );
}

/// An owner's initial on a tile, the way the boards draw its avatar.
function OwnerTile({ login }: { login: string }) {
  return (
    <span
      aria-hidden
      className="flex size-7 shrink-0 items-center justify-center rounded-md bg-(--surface-selected) text-xs leading-3.5 dark:bg-veil-strong font-semibold text-foreground"
    >
      {login[0]}
    </span>
  );
}

/// The boards' dialogs: wider than the app's default, a larger title.
const DIALOG = "max-w-[440px] grid-cols-[minmax(0,1fr)] gap-[18px] p-6";
const DIALOG_TITLE = "text-lg leading-6 font-semibold";

function ReposDialog({ org, owner, onClose }: { org: CloudOrg; owner: GithubOwner; onClose: () => void }) {
  const [repos, setRepos] = useState<GithubRepos | null>(null);
  const [error, setError] = useState<string | null>(null);
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    invoke<GithubRepos>("cloud_github_repos", { org: org.id, owner: owner.id }, LOCAL)
      .then(setRepos)
      .catch((e) => setError(String(e)));
  }, [org.id, owner.id]);

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className={DIALOG}
        showClose={false}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          done.current?.focus();
        }}
      >
        <DialogHeader className="gap-1.5">
          <div className="flex items-center">
            <DialogTitle className={`${DIALOG_TITLE} flex-1`}>{owner.login}'s repositories</DialogTitle>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="cursor-pointer rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <DialogDescription className="leading-[18px]">
            {repos ? reachLine(org.name, repos.repos.length) : error ? <span className="text-destructive">{error}</span> : "Reading GitHub…"}
          </DialogDescription>
        </DialogHeader>
        {repos ? (
          repos.repos.length > 0 && (
            <ul className="flex max-h-80 flex-col overflow-y-auto rounded-lg bg-background dark:bg-(--veil-card)">
              {repos.repos.map((repo) => (
                <li key={repo.id} className="flex h-10 shrink-0 items-center gap-2.5 border-hairline px-3 not-first:border-t">
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate font-mono text-xs leading-4">{repo.fullName}</span>
                </li>
              ))}
            </ul>
          )
        ) : (
          !error && <Spinner className="justify-self-center" />
        )}
        <div className="flex items-center gap-2 pt-1">
          {owner.manageUrl && (
            <button
              type="button"
              onClick={() => open(owner.manageUrl!)}
              className="flex cursor-pointer items-center gap-1 rounded-sm text-ui leading-4 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              Change on GitHub
              <ArrowUpRight className="size-3" />
            </button>
          )}
          <Button ref={done} size="sm" className="ml-auto" onClick={onClose}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function DisconnectDialog({
  org,
  owner,
  onClose,
  onDone,
}: {
  org: CloudOrg;
  owner: GithubOwner;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const disconnect = () => {
    setBusy(true);
    invoke("cloud_github_disconnect", { org: org.id, owner: owner.id }, LOCAL)
      .then(() => {
        onDone();
        onClose();
      })
      .catch((e) => {
        setError(String(e));
        setBusy(false);
      });
  };
  const there = owner.manageUrl ? (
    <button
      type="button"
      onClick={() => open(owner.manageUrl!)}
      className="cursor-pointer underline decoration-muted-foreground/50 underline-offset-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      remove it there
    </button>
  ) : (
    "remove it there"
  );

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent
        className={DIALOG}
        showClose={false}
        dismissible={!busy}
        // Focus starts on the safe answer, not on the link in the sentence.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader className="gap-1.5">
          <DialogTitle className={DIALOG_TITLE}>
            Disconnect {owner.login} from {org.name}?
          </DialogTitle>
          <DialogDescription className="leading-[18px]">
            Cloud machines lose access to its repos. The Wain GitHub App stays installed on GitHub; {there} if you want.
          </DialogDescription>
        </DialogHeader>
        {error && <p className="text-ui text-destructive">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <Button ref={cancel} variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={disconnect}
            disabled={busy}
            className="bg-destructive text-white hover:bg-destructive/90"
          >
            Disconnect
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
