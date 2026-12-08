import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Eye, EyeOff, Info, Minus, Plus, RotateCw, Search, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import SettingsHeaderAction, { useSettingsHeading } from "@/components/settings/headerAction";
import { AddRow, IconTile, SettingsCard, SettingsSection } from "@/components/settings/SettingsCard";
import { RowMenu } from "@/components/settings/ServersSettings";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import Spinner from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import type { CloudOrg, GithubCard, GithubRepos } from "@/lib/cloudGithub";
import {
  activityLine,
  ago,
  BASE_BENEFIT,
  baseLine,
  changeItems,
  ENV_NAME,
  keptLine,
  logTone,
  PART_LABELS,
  rowLine,
  STATE_WORDS,
  stateTitle,
  stepTime,
  TOOL_LABELS,
  versionChoices,
  versionLabel,
  type BuildStep,
  type ChangeItem,
  type CloudProject,
  type Detected,
  type Part,
  type ProjectApp,
  type ProjectRow,
  type ProjectState,
  type RuntimeEntry,
} from "@/lib/cloudProjects";
import { invoke, LOCAL } from "@/lib/transport";
import { cn } from "@/lib/utils";

/// Settings → Cloud → Projects (#259): the org's Cloud projects on the Cloud
/// page, and a project's setup on a page of its own inside the tab. Drawn to
/// the "Cloud 6 · Project bases" boards in Paper ("Wain — Design System" ›
/// Desktop). Everything is asked of wainhq.com through This Mac's server.

const open = (url: string) => void openUrl(url).catch(console.error);
const errorText = (e: unknown) => String(e);

/// The boards' dialogs: wider than the app's default, a larger title.
const DIALOG = "grid-cols-[minmax(0,1fr)] gap-4 p-6";
const DIALOG_TITLE = "text-lg leading-[22px] font-semibold";

/// How often a page watching a build reads it again; the site moves the build
/// on at most this often.
const BUILD_POLL = 2000;
const PERMISSION_POLL = 60_000;

function Failure({ text }: { text: string }) {
  return <p className="px-0.5 text-ui text-destructive">{text}</p>;
}

/// The boards' cube, a repo set up on Cloud.
function CubeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("size-3.5 shrink-0", className)} aria-hidden>
      <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9ZM4 7.5l8 4.5 8-4.5M12 12v9" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" />
    </svg>
  );
}

/// A ring with its quarter lit, turning: something running.
function Ring({ className, width = 3.5 }: { className?: string; width?: number }) {
  return (
    <svg viewBox="0 0 24 24" className={cn("shrink-0 animate-spin", className)} aria-hidden>
      <circle cx="12" cy="12" r="9" fill="none" stroke="var(--hairline)" strokeWidth={width} />
      <path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" />
    </svg>
  );
}

const Dot = ({ className }: { className: string }) => <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", className)} />;

/// The glyph before a project's state, in a row or on its base card.
function StateGlyph({ state, size }: { state: ProjectState; size: "row" | "card" }) {
  switch (state) {
    case "ready":
      return <Dot className="bg-accent-add" />;
    case "out_of_date":
      return <Dot className="bg-accent-command" />;
    case "building":
      return <Ring className={size === "row" ? "size-2.5" : "size-3"} width={size === "row" ? 4 : 3.5} />;
    case "failed":
      return (
        <svg viewBox="0 0 24 24" className="size-3 shrink-0" aria-hidden>
          <circle cx="12" cy="12" r="10" fill="var(--destructive)" />
          <path d="m8.5 8.5 7 7m0-7-7 7" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" />
        </svg>
      );
    case "stopped":
      return <Dot className="bg-destructive" />;
    case "not_built":
      return <Dot className="bg-muted-foreground/40" />;
  }
}

/// "Detected": a part still as Wain read it from the repo.
function DetectedMark() {
  return (
    <span className="flex h-[18px] shrink-0 items-center rounded-full bg-card px-1.5 text-xs leading-[15px] font-normal text-muted-foreground ring-1 ring-hairline ring-inset">
      Detected
    </span>
  );
}

/// A section of the setup page: its heading, a line under it, and a mark at
/// its far end.
function Section({ title, sub, mark, children }: { title: string; sub?: string; mark?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-col gap-0.5 px-0.5">
        <h2 className="flex min-h-[18px] items-center gap-2 text-ui leading-4 font-semibold">
          <span className="min-w-0 flex-1">{title}</span>
          {mark}
        </h2>
        {sub && <p className="text-ui leading-4 text-muted-foreground">{sub}</p>}
      </div>
      {children}
    </section>
  );
}

/// A card whose rows split by a hairline, edge to edge.
function Rows({ children, className }: { children: ReactNode; className?: string }) {
  return <SettingsCard className={cn("[&>*+*]:border-t [&>*+*]:border-hairline", className)}>{children}</SettingsCard>;
}

// ── the Projects card ───────────────────────────────────────────────────────

/// The Cloud page's Projects card: each of the org's projects with its base's
/// state, and Add project. `clock` is the page's own refresh, a fresh
/// `cloud_orgs` answer each minute; a build under way is read every 3s.
export function ProjectsSection({ org, clock, onOpen }: { org: CloudOrg; clock: unknown; onOpen: (project: { id: string; repo: string }) => void }) {
  const [rows, setRows] = useState<{ org: string; projects: ProjectRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(() => {
    let live = true;
    invoke<{ projects: ProjectRow[] }>("cloud_projects", { org: org.id }, LOCAL)
      .then((r) => {
        if (!live) return;
        setRows({ org: org.id, projects: r.projects });
        setError(null);
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [org.id]);

  useEffect(load, [load, clock]);
  const shown = rows?.org === org.id ? rows.projects : null;
  const building = !!shown?.some((p) => p.state === "building");
  useEffect(() => {
    if (!building) return;
    let stop = () => {};
    const timer = setInterval(() => {
      stop();
      stop = load();
    }, 3000);
    return () => {
      clearInterval(timer);
      stop();
    };
  }, [building, load]);

  return (
    <SettingsSection title="Projects">
      {shown ? (
        <SettingsCard>
          {shown.map((p) => (
            <ProjectRowButton key={p.id} row={p} onOpen={() => onOpen({ id: p.id, repo: p.repo })} />
          ))}
          <AddRow label="Add project" onClick={() => setAdding(true)} />
        </SettingsCard>
      ) : (
        <SettingsCard className="items-center py-6">{!error && <Spinner />}</SettingsCard>
      )}
      {error && <Failure text={error} />}
      {adding && (
        <AddProjectDialog
          org={org}
          added={shown?.map((p) => p.repo.toLowerCase()) ?? []}
          onClose={() => setAdding(false)}
          onAdded={(project) => {
            setAdding(false);
            onOpen(project);
          }}
        />
      )}
    </SettingsSection>
  );
}

function ProjectRowButton({ row, onOpen }: { row: ProjectRow; onOpen: () => void }) {
  const word = STATE_WORDS[row.state];
  const line = rowLine(row);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group/row flex w-full cursor-pointer flex-col text-left outline-none first:rounded-t-xl hover:bg-(--veil-raised) focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span aria-hidden data-divider className="ml-[54px] h-px self-stretch bg-hairline" />
      <span className="flex items-center gap-3 py-[13px] pr-3 pl-3.5">
        <IconTile>
          <CubeIcon />
        </IconTile>
        <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className="truncate text-ui leading-4 font-medium">{row.repo}</span>
          <span className="flex min-w-0 items-center gap-1.5 text-ui leading-4 text-muted-foreground">
            <StateGlyph state={row.state} size="row" />
            <span className="truncate">
              {word && <span className="text-foreground">{word}</span>}
              {word && line && " · "}
              {line}
            </span>
          </span>
        </span>
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={2.2} />
      </span>
    </button>
  );
}

// ── Add project ─────────────────────────────────────────────────────────────

/// The org's connected repos, from each connected GitHub owner, with those
/// already added marked Added.
function AddProjectDialog({
  org,
  added,
  onClose,
  onAdded,
}: {
  org: CloudOrg;
  added: string[];
  onClose: () => void;
  onAdded: (project: { id: string; repo: string }) => void;
}) {
  const [owners, setOwners] = useState<string[] | null>(null);
  const [repos, setRepos] = useState<string[] | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      const card = await invoke<GithubCard>("cloud_github", { org: org.id }, LOCAL);
      const connected = card.owners.filter((o) => o.state === "connected");
      const lists = await Promise.all(connected.map((o) => invoke<GithubRepos>("cloud_github_repos", { org: org.id, owner: o.id }, LOCAL)));
      if (!live) return;
      setOwners(connected.map((o) => o.login));
      setRepos(lists.flatMap((l) => l.repos.map((r) => r.fullName)).sort((a, b) => a.localeCompare(b)));
    })().catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [org.id]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (repos ?? []).filter((r) => !q || r.toLowerCase().includes(q));
    // Added ones first, as the board lists them: what the org already has.
    return [...list.filter((r) => added.includes(r.toLowerCase())), ...list.filter((r) => !added.includes(r.toLowerCase()))];
  }, [repos, query, added]);

  const add = () => {
    if (!picked) return;
    setBusy(true);
    setError(null);
    invoke<{ project: CloudProject }>("cloud_project_add", { org: org.id, repo: picked }, LOCAL)
      .then(({ project }) => onAdded({ id: project.id, repo: project.repo }))
      .catch((e) => {
        setError(errorText(e));
        setBusy(false);
      });
  };

  const through = owners?.length ? owners.join(" and ") : null;
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className={cn(DIALOG, "max-w-[460px]")} showClose={false} dismissible={!busy}>
        <DialogHeader className="flex-row items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle className={DIALOG_TITLE}>Add project</DialogTitle>
            <DialogDescription className="leading-[17px]">
              {owners === null
                ? "Reading GitHub…"
                : through
                  ? `Repos ${org.name} reaches through ${through} on GitHub.`
                  : `${org.name} has no GitHub connected yet. Connect GitHub on the Cloud page first.`}
            </DialogDescription>
          </div>
          <CloseButton onClick={onClose} disabled={busy} />
        </DialogHeader>
        {repos && repos.length > 0 && (
          <label className="flex h-8 items-center gap-2 rounded-md bg-background px-2.5 ring-1 ring-border ring-inset focus-within:ring-ring/60">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search repos"
              aria-label="Search repos"
              className="min-w-0 flex-1 bg-transparent text-ui leading-4 outline-none placeholder:text-muted-foreground"
            />
          </label>
        )}
        {repos ? (
          shown.length > 0 && (
            <ul role="listbox" aria-label="Repos" className="flex max-h-72 flex-col overflow-y-auto rounded-lg bg-background [&>*+*]:border-t [&>*+*]:border-hairline">
              {shown.map((repo) => {
                const isAdded = added.includes(repo.toLowerCase());
                const on = picked === repo;
                return (
                  <li key={repo} role="option" aria-selected={on} aria-disabled={isAdded || undefined}>
                    <button
                      type="button"
                      disabled={isAdded}
                      onClick={() => setPicked(repo)}
                      className={cn(
                        "flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-ui leading-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
                        isAdded ? "text-muted-foreground" : "cursor-pointer hover:bg-(--veil-raised)",
                        on && "bg-card font-medium",
                      )}
                    >
                      <CubeIcon className={isAdded ? "text-muted-foreground" : ""} />
                      <span className="min-w-0 flex-1 truncate">{repo}</span>
                      {isAdded ? <span className="text-xs leading-[15px]">Added</span> : on && <Check className="size-3.5" strokeWidth={2.4} />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )
        ) : (
          !error && <Spinner className="justify-self-center" />
        )}
        {error && <p className="text-ui text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={add} disabled={!picked || busy}>
            {busy ? "Reading the repo…" : "Add project"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CloseButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label="Close"
      className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
    >
      <X className="size-3.5" />
    </button>
  );
}

// ── the setup page ──────────────────────────────────────────────────────────

/// One project's page inside Settings → Cloud: its base, then the setup's four
/// parts down the page (Ismat's H1), then its activity. A reader who can't
/// push to the repo sees it all with no edit controls.
export function ProjectPage({
  org,
  site,
  id,
  repo,
  onBack,
}: {
  org: CloudOrg;
  /// wainhq.com as This Mac's server reaches it, for Add credit.
  site: string;
  id: string;
  /// The repo's name, drawn as the title before the project has loaded.
  repo: string;
  onBack: () => void;
}) {
  const [project, setProject] = useState<CloudProject | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const reading = useRef(false);
  const saving = useRef<Promise<unknown>>(Promise.resolve());
  // Saves started and saves not yet answered: an answer from before the newest
  // edit would take it off the page, and the next edit would build on that.
  const edits = useRef(0);
  const queued = useRef(0);

  useSettingsHeading({ title: project?.repo ?? (repo || "Project"), back: { label: "Cloud", onBack } });

  const load = useCallback((keepError = false) => {
    if (reading.current) return;
    reading.current = true;
    const at = edits.current;
    const during = queued.current;
    return invoke<{ project: CloudProject }>("cloud_project", { org: org.id, id }, LOCAL)
      .then(({ project }) => {
        if (during || queued.current || edits.current !== at) return;
        setProject(project);
        if (!keepError || project.canEdit === false) setError(null);
      })
      .catch((e) => { if (!keepError) setError(errorText(e)); })
      .finally(() => {
        reading.current = false;
      });
  }, [org.id, id]);

  useEffect(() => { void load(); }, [load]);
  const building = project?.state === "building";
  const readOnly = project?.canEdit === false;
  useEffect(() => {
    if (!building && !readOnly) return;
    const timer = setInterval(load, building ? BUILD_POLL : PERMISSION_POLL);
    return () => clearInterval(timer);
  }, [building, readOnly, load]);

  /// Runs one change the site answers with the project as it now stands,
  /// drawn unless `stale` says a newer edit is still on its way.
  const act = (command: string, args: Record<string, unknown> = {}, stale?: () => boolean) => {
    setBusy(true);
    setError(null);
    return invoke<{ project: CloudProject }>(command, { org: org.id, id, ...args }, LOCAL)
      .then(({ project }) => {
        if (!stale?.()) setProject(project);
        return true;
      })
      .catch((e) => {
        setError(errorText(e));
        return false;
      })
      .finally(() => setBusy(false));
  };
  /// A save replaces each part whole, so it lands on the page at once and runs
  /// after the one before: an edit made before the last answer (a blur, then a
  /// Switch) builds on it rather than sending the old array back.
  const save = (changes: Partial<Record<Part, unknown>>) => {
    const shown = changes.env ? { ...changes, env: (changes.env as { name: string }[]).map(({ name }) => ({ name })) } : changes;
    setProject((p) => p && { ...p, ...(shown as Partial<CloudProject>) });
    edits.current += 1;
    queued.current += 1;
    const run = saving.current
      .then(() => act("cloud_project_save", { changes }, () => queued.current > 1))
      .then((ok) => {
        queued.current -= 1;
        if (!ok && !queued.current) load();
        return ok;
      });
    saving.current = run;
    return run;
  };

  const readOnlyMessage = readOnly
    ? `Only someone who can push to ${project?.repo} can change its setup, build its base or see its values.`
    : "";
  const maintainerTip = "Ask a repository maintainer for push access.";
  const permissionStatus = <div role="status" className="sr-only">{readOnly ? `${readOnlyMessage} ${maintainerTip}` : ""}</div>;

  if (!project) {
    return (
      <>
        {permissionStatus}
        <SettingsCard className="items-center py-6">{!error && <Spinner />}</SettingsCard>
        {error && <Failure text={error} />}
      </>
    );
  }
  const canEdit = !readOnly;
  const marked = (part: Part) => project.detected.includes(part);

  return (
    <>
      {permissionStatus}
      <SettingsHeaderAction>
        <div className="ml-auto flex items-center gap-1.5">
          {/* Removing deletes the setup, so it goes with the other edits. */}
          {canEdit && (
            <>
              <Button variant="outline" size="sm" onClick={() => setDetecting(true)}>
                <RotateCw className="size-3.5" strokeWidth={2} />
                Detect again
              </Button>
              <RowMenu name={project.repo}>
                <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>
                  Remove project
                </DropdownMenuItem>
              </RowMenu>
            </>
          )}
        </div>
      </SettingsHeaderAction>
      {!canEdit && (
        <div className="-mt-3 space-y-1 px-0.5 text-ui leading-4 text-muted-foreground">
          <p>{readOnlyMessage}</p>
          <p>{maintainerTip}</p>
        </div>
      )}
      {error && <Failure text={error} />}
      <BaseCard
        project={project}
        org={org}
        site={site}
        canEdit={canEdit}
        busy={busy}
        // A blur's save goes first, or the base is built from the setup before it.
        onBuild={() => void saving.current.then(async () => {
          if (!await act("cloud_project_build", {}, () => queued.current > 0)) await load(true);
        })}
        onCancel={() => void act("cloud_project_cancel")}
      />
      <EnvSection project={project} org={org} canEdit={canEdit} onSave={save} onRevealed={load} />
      <Section title="Runtime">
        <RuntimeRows runtime={project.runtime} marked={marked("runtime")} canEdit={canEdit} onSave={(runtime) => void save({ runtime })} />
      </Section>
      <Section title="Install" mark={marked("install") && <DetectedMark />}>
        <InstallCard install={project.install} canEdit={canEdit} onSave={(install) => void save({ install })} />
      </Section>
      <Section title="Apps">
        <AppRows apps={project.apps} marked={marked("apps")} canEdit={canEdit} onSave={(apps) => save({ apps })} />
      </Section>
      {project.activity.length > 0 && <ActivitySection project={project} />}
      {detecting && (
        <DetectDialog
          org={org}
          project={project}
          onClose={() => setDetecting(false)}
          onApplied={(next) => {
            setProject(next);
            setDetecting(false);
          }}
        />
      )}
      {removing && <RemoveDialog org={org} project={project} onClose={() => setRemoving(false)} onRemoved={onBack} />}
    </>
  );
}

// ── the base ────────────────────────────────────────────────────────────────

function BaseCard({
  project,
  org,
  site,
  canEdit,
  busy,
  onBuild,
  onCancel,
}: {
  project: CloudProject;
  org: CloudOrg;
  site: string;
  canEdit: boolean;
  busy: boolean;
  onBuild: () => void;
  onCancel: () => void;
}) {
  const { state, build } = project;
  const stopped = state === "stopped";
  const red = state === "failed" || stopped;
  // A build's steps show while it runs and where it ended; a base the setup has
  // since moved past shows only its line.
  const steps = build && (state === "building" || state === "failed" || stopped || (state === "ready" && build.status === "ready")) ? build.steps : null;
  const logStep = build && (state === "building" || state === "failed") && build.at !== null ? build.steps[build.at] : null;
  const rebuild = state === "not_built" ? "Build base" : "Rebuild";

  return (
    <Section title="Base">
      <SettingsCard className="overflow-clip">
        <div className={cn("flex items-center gap-3 py-3 pr-3 pl-3.5", stopped && "bg-destructive/10")}>
          {stopped && (
            <svg viewBox="0 0 24 24" className="size-4 shrink-0" aria-hidden>
              <circle cx="12" cy="12" r="9" fill="none" stroke="var(--destructive)" strokeWidth="1.9" />
              <path d="M10 8.5v7M14 8.5v7" fill="none" stroke="var(--destructive)" strokeWidth="1.9" strokeLinecap="round" />
            </svg>
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-[3px]" role="status">
            <div className="flex items-center gap-1.5">
              {!stopped && <StateGlyph state={state} size="card" />}
              <span className={cn("text-ui leading-4 font-medium", red && "text-destructive")}>{stateTitle(project)}</span>
            </div>
            <span className="text-ui leading-4 text-muted-foreground">{baseLine(project)}</span>
          </div>
          {stopped && (
            <Button variant="outline" size="sm" onClick={() => open(`${site}/app/${org.slug}/billing`)}>
              Add credit
              <ArrowUpRight className="size-2.5" strokeWidth={2.4} />
            </Button>
          )}
          {state === "building" ? (
            <Button variant="outline" size="sm" onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
          ) : (
            canEdit && (
              // Out of Cloud time, a rebuild would stop again at once: Add credit first.
              <Button variant={state === "out_of_date" || state === "not_built" ? "default" : "outline"} size="sm" onClick={onBuild} disabled={busy || stopped}>
                {rebuild}
              </Button>
            )
          )}
        </div>
        {canEdit && state === "not_built" && <p className="px-3.5 pb-3 text-ui leading-4 text-muted-foreground">{BASE_BENEFIT}</p>}
        {steps && (
          <ol className={cn("flex flex-col gap-2 border-t border-hairline px-3.5 pt-3", logStep?.log.length ? "pb-3" : "pb-3.5")}>
            {steps.map((s, i) => (
              <StepRow key={i} step={s.state === "running" && build ? { ...s, ms: runningFor(build, i) } : s} />
            ))}
          </ol>
        )}
        {logStep && logStep.log.length > 0 && <BuildLog lines={logStep.log} live={state === "building"} />}
      </SettingsCard>
    </Section>
  );
}

/// How long the running step has run: the site times a step only once it
/// ends, so it is the build's age less the steps before it, as the site counts.
function runningFor(build: { startedAt: string; steps: BuildStep[] }, at: number): number {
  const before = build.steps.slice(0, at).reduce((n, s) => n + (s.ms ?? 0), 0);
  return Math.max(0, Date.now() - Date.parse(build.startedAt) - before);
}

function StepGlyph({ state }: { state: BuildStep["state"] }) {
  switch (state) {
    case "done":
      return <Check className="size-3.5 shrink-0 text-accent-add" strokeWidth={2.4} aria-label="Done" />;
    case "running":
      return <Ring className="size-3.5" width={2.6} />;
    case "failed":
      return <X className="size-3.5 shrink-0 text-destructive" strokeWidth={2.4} aria-label="Failed" />;
    case "stopped":
      return (
        <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-label="Stopped">
          <path d="M10 7v10M14 7v10" fill="none" stroke="var(--destructive)" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      );
    case "waiting":
      return (
        <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" aria-label="Waiting">
          <circle cx="12" cy="12" r="7" fill="none" stroke="var(--hairline)" strokeWidth="2" />
        </svg>
      );
  }
}

function StepRow({ step }: { step: BuildStep }) {
  const strong = step.state === "running" || step.state === "stopped" || step.state === "failed";
  return (
    <li className="flex items-center gap-2">
      <StepGlyph state={step.state} />
      <span
        className={cn(
          "min-w-0 flex-1 text-ui leading-4",
          strong ? "font-medium" : "text-muted-foreground",
          step.state === "failed" && "text-destructive",
        )}
      >
        {step.name}
      </span>
      {step.ms !== null && <span className="text-ui leading-4 text-muted-foreground tabular-nums">{stepTime(step.ms)}</span>}
    </li>
  );
}

/// A step's newest lines, kept scrolled to the end while the build runs.
function BuildLog({ lines, live }: { lines: string[]; live: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);
  return (
    <div
      ref={box}
      aria-label="Log"
      className="mx-3.5 mb-3.5 flex max-h-60 flex-col gap-0.5 overflow-y-auto rounded-md bg-card px-3 py-2.5 ring-1 ring-hairline"
    >
      {lines.map((line, i) => {
        const tone = logTone(line);
        return (
          <div
            key={i}
            className={cn(
              "font-mono text-[11.5px] leading-[17px] break-all whitespace-pre-wrap",
              tone === "echo" ? "text-muted-foreground" : tone === "bad" ? "text-destructive" : "text-foreground",
            )}
          >
            {line || " "}
            {live && i === lines.length - 1 && <span aria-hidden> ▍</span>}
          </div>
        );
      })}
    </div>
  );
}

// ── environment variables ───────────────────────────────────────────────────

const DOTS = "••••••••••••••••";

function EnvSection({
  project,
  org,
  canEdit,
  onSave,
  onRevealed,
}: {
  project: CloudProject;
  org: CloudOrg;
  canEdit: boolean;
  onSave: (changes: { env: { name: string; value?: string }[] }) => Promise<boolean>;
  /// The site logs every reveal, so the page reads Activity again after one.
  onRevealed: () => void;
}) {
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Values belong to one project; another one's never show here.
  useEffect(() => setRevealed({}), [project.id]);

  const names = project.env.map((e) => e.name);
  const kept = (except?: string) => names.filter((n) => n !== except).map((name) => ({ name }));

  const reveal = (name: string) => {
    if (name in revealed) {
      setRevealed(({ [name]: _, ...rest }) => rest);
      return;
    }
    invoke<{ name: string; value: string }>("cloud_project_reveal", { org: org.id, id: project.id, name }, LOCAL)
      .then(({ value }) => {
        setRevealed((r) => ({ ...r, [name]: value }));
        onRevealed();
      })
      .catch((e) => setError(errorText(e)));
  };
  const write = async (env: { name: string; value?: string }[], forget?: string) => {
    setError(null);
    const ok = await onSave({ env });
    if (ok && forget) setRevealed(({ [forget]: _, ...rest }) => rest);
    return ok;
  };

  return (
    <Section title="Environment variables" sub="Agents on the machine can read these.">
      <Rows>
        {project.env.map(({ name }) =>
          editing === name ? (
            <EnvEditRow
              key={name}
              name={name}
              onCancel={() => setEditing(null)}
              onSave={async (value) => {
                if (await write([...kept(name), { name, value }], name)) setEditing(null);
              }}
              onRemove={async () => {
                if (await write(kept(name), name)) setEditing(null);
              }}
            />
          ) : (
            <div key={name} className="flex items-center gap-3 py-2.5 pr-3 pl-3.5">
              <span className="w-[200px] shrink-0 truncate font-mono text-xs leading-4">{name}</span>
              {canEdit ? (
                <button
                  type="button"
                  onClick={() => setEditing(name)}
                  aria-label={`Change ${name}`}
                  className="min-w-0 flex-1 cursor-text truncate rounded-sm text-left font-mono text-xs leading-4 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <EnvValue value={revealed[name]} />
                </button>
              ) : (
                <span className="min-w-0 flex-1 truncate font-mono text-xs leading-4">
                  <EnvValue value={revealed[name]} />
                </span>
              )}
              {canEdit && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="rounded-md text-muted-foreground hover:text-foreground"
                  onClick={() => reveal(name)}
                  aria-label={name in revealed ? `Hide value of ${name}` : `Show value of ${name}`}
                  aria-pressed={name in revealed}
                >
                  {name in revealed ? <EyeOff className="size-4" strokeWidth={1.8} /> : <Eye className="size-4" strokeWidth={1.8} />}
                </Button>
              )}
            </div>
          ),
        )}
        {adding && (
          <EnvAddRow
            taken={names}
            onCancel={() => setAdding(false)}
            onSave={async (name, value) => {
              if (await write([...kept(), { name, value }])) setAdding(false);
            }}
          />
        )}
        {canEdit && !adding && (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="flex w-full cursor-pointer items-center gap-2 py-3 pr-3 pl-3.5 text-left text-ui leading-4 outline-none last:rounded-b-xl first:rounded-t-xl hover:bg-(--veil-raised) focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Plus className="size-3.5 text-muted-foreground" strokeWidth={2} />
            Add variable
          </button>
        )}
        {!canEdit && names.length === 0 && <p className="py-3 pr-3 pl-3.5 text-ui leading-4 text-muted-foreground">No variables</p>}
      </Rows>
      {error && <Failure text={error} />}
    </Section>
  );
}

function EnvValue({ value }: { value: string | undefined }) {
  return value === undefined ? (
    <span className="tracking-[0.1em] text-muted-foreground" aria-label="Hidden">
      {DOTS}
    </span>
  ) : (
    <span className="select-text">{value || <span className="text-muted-foreground">Empty</span>}</span>
  );
}

const FIELD =
  "min-w-0 rounded-md bg-card px-2 py-1 font-mono text-xs leading-4 ring-1 ring-hairline outline-none placeholder:font-sans placeholder:text-muted-foreground focus:ring-ring/60";

/// A variable's value being replaced: paste the new one, Enter saves.
function EnvEditRow({ name, onCancel, onSave, onRemove }: { name: string; onCancel: () => void; onSave: (value: string) => void; onRemove: () => void }) {
  const [value, setValue] = useState("");
  return (
    <div className="flex items-center gap-3 py-2 pr-3 pl-3.5">
      <span className="w-[200px] shrink-0 truncate font-mono text-xs leading-4">{name}</span>
      <input
        autoFocus
        type="password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && value) onSave(value);
          if (e.key === "Escape") onCancel();
        }}
        placeholder="Paste a new value, then press Enter"
        aria-label={`New value of ${name}`}
        className={cn(FIELD, "flex-1")}
      />
      <Button variant="ghost" size="icon-sm" className="rounded-md text-muted-foreground hover:text-destructive" onClick={onRemove} aria-label={`Remove ${name}`}>
        <Trash2 className="size-3.5" />
      </Button>
      <Button variant="ghost" size="icon-sm" className="rounded-md text-muted-foreground hover:text-foreground" onClick={onCancel} aria-label="Cancel">
        <X className="size-3.5" />
      </Button>
    </div>
  );
}

function EnvAddRow({ taken, onCancel, onSave }: { taken: string[]; onCancel: () => void; onSave: (name: string, value: string) => void }) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const bad = name && !ENV_NAME.test(name) ? `${name} isn't a variable name.` : taken.includes(name) ? `${name} is already here.` : null;
  const submit = () => name && !bad && onSave(name, value);
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") submit();
    if (e.key === "Escape") onCancel();
  };
  return (
    <div className="flex flex-col gap-1.5 py-2 pr-3 pl-3.5">
      <div className="flex items-center gap-3">
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value.trim())}
          onKeyDown={keys}
          placeholder="NAME"
          aria-label="Variable name"
          spellCheck={false}
          className={cn(FIELD, "w-[200px] shrink-0")}
        />
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={keys}
          placeholder="Value"
          aria-label="Value"
          className={cn(FIELD, "flex-1")}
        />
        <Button size="sm" onClick={submit} disabled={!name || !!bad}>
          Add
        </Button>
        <Button variant="ghost" size="icon-sm" className="rounded-md text-muted-foreground hover:text-foreground" onClick={onCancel} aria-label="Cancel">
          <X className="size-3.5" />
        </Button>
      </div>
      {bad && <p className="text-xs text-destructive">{bad}</p>}
    </div>
  );
}

// ── runtime, install, apps ──────────────────────────────────────────────────

function RuntimeRows({
  runtime,
  marked,
  canEdit,
  onSave,
}: {
  runtime: RuntimeEntry[];
  marked: boolean;
  canEdit: boolean;
  onSave: (runtime: RuntimeEntry[]) => void;
}) {
  if (!runtime.length) {
    return (
      <Rows>
        <p className="py-3 pr-3 pl-3.5 text-ui leading-4 text-muted-foreground">Nothing found. The machine's own tools are used.</p>
      </Rows>
    );
  }
  return (
    <Rows>
      {runtime.map((r) => (
        <div key={r.tool} className="flex min-h-12 items-center gap-3 py-2.5 pr-3 pl-3.5">
          <span className="min-w-0 flex-1 text-ui leading-4 font-medium">{TOOL_LABELS[r.tool]}</span>
          {marked && <DetectedMark />}
          {canEdit ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`${TOOL_LABELS[r.tool]} version`}
                  className="flex h-7 w-24 shrink-0 cursor-pointer items-center justify-between gap-1.5 rounded-md bg-card px-2.5 text-ui leading-4 font-medium ring-1 ring-hairline outline-none hover:bg-(--veil-raised) focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <span className="truncate">{versionLabel(r.version)}</span>
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" strokeWidth={2.4} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-28">
                {versionChoices(r.tool, r.version).map((v) => (
                  <DropdownMenuItem
                    key={v}
                    onSelect={() => v !== r.version && onSave(runtime.map((o) => (o.tool === r.tool ? { ...o, version: v } : o)))}
                  >
                    <span className="flex-1">{versionLabel(v)}</span>
                    {v === r.version && <Check className="size-3.5" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <span className="text-ui leading-4 font-medium">{versionLabel(r.version)}</span>
          )}
        </div>
      ))}
    </Rows>
  );
}

/// The install command, one or more lines, saved when the field is left.
function InstallCard({ install, canEdit, onSave }: { install: string; canEdit: boolean; onSave: (install: string) => void }) {
  const [text, setText] = useState(install);
  useEffect(() => setText(install), [install]);
  const box = "w-full rounded-md bg-card px-3 py-2.5 font-mono text-xs leading-[18px] ring-1 ring-hairline";
  return (
    <SettingsCard className="px-3.5 py-3">
      {canEdit ? (
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => text.trim() !== install && onSave(text.trim())}
          rows={Math.max(2, text.split("\n").length)}
          spellCheck={false}
          placeholder="No install command"
          aria-label="Install command"
          className={cn(box, "resize-none outline-none placeholder:font-sans placeholder:text-muted-foreground focus:ring-ring/60")}
        />
      ) : (
        <pre className={cn(box, "whitespace-pre-wrap")}>{install || <span className="font-sans text-muted-foreground">No install command</span>}</pre>
      )}
    </SettingsCard>
  );
}

function AppRows({
  apps,
  marked,
  canEdit,
  onSave,
}: {
  apps: ProjectApp[];
  marked: boolean;
  canEdit: boolean;
  onSave: (apps: ProjectApp[]) => Promise<boolean>;
}) {
  if (!apps.length) {
    return (
      <Rows>
        <p className="py-3 pr-3 pl-3.5 text-ui leading-4 text-muted-foreground">No apps found to build or test.</p>
      </Rows>
    );
  }
  const change = (name: string, patch: Partial<ProjectApp>) => onSave(apps.map((a) => (a.name === name ? { ...a, ...patch } : a)));
  return (
    <Rows>
      {apps.map((app) => (
        <div key={app.name} className="flex items-start gap-3 py-3 pr-3 pl-3.5">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <span className="text-ui leading-4 font-medium">{app.name}</span>
              {marked && <DetectedMark />}
            </div>
            {(["build", "test"] as const).map((field) => (
              <div key={field} className="flex items-center gap-2">
                <span className="w-9 shrink-0 text-ui leading-4 text-muted-foreground">{field === "build" ? "Build" : "Test"}</span>
                <CommandField
                  value={app[field]}
                  label={`${app.name}'s ${field} command`}
                  dim={!app.enabled}
                  canEdit={canEdit}
                  onSave={(value) => void change(app.name, { [field]: value })}
                />
              </div>
            ))}
          </div>
          {canEdit ? (
            <Switch checked={app.enabled} onCheckedChange={(enabled) => void change(app.name, { enabled })} aria-label={`Build and test ${app.name}`} />
          ) : (
            !app.enabled && <span className="text-ui leading-4 text-muted-foreground">Off</span>
          )}
        </div>
      ))}
    </Rows>
  );
}

/// A build or test command drawn as text, edited in place and saved when left.
function CommandField({ value, label, dim, canEdit, onSave }: { value: string; label: string; dim: boolean; canEdit: boolean; onSave: (value: string) => void }) {
  const [text, setText] = useState(value);
  // Escape's blur runs before the reset renders, so it must not save the edit.
  const cancelled = useRef(false);
  useEffect(() => setText(value), [value]);
  const look = cn("min-w-0 flex-1 font-mono text-xs leading-4", dim ? "text-muted-foreground" : "text-foreground");
  if (!canEdit) return <span className={cn(look, "truncate")}>{value || <span className="text-muted-foreground">none</span>}</span>;
  return (
    <input
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        if (cancelled.current) cancelled.current = false;
        else if (text.trim() !== value) onSave(text.trim());
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          cancelled.current = true;
          setText(value);
          e.currentTarget.blur();
        }
      }}
      placeholder="none"
      aria-label={label}
      spellCheck={false}
      className={cn(look, "-mx-1 rounded-sm bg-transparent px-1 outline-none placeholder:text-muted-foreground hover:bg-(--veil-raised) focus:bg-card focus:ring-1 focus:ring-ring/60")}
    />
  );
}

// ── activity ────────────────────────────────────────────────────────────────

function ActivitySection({ project }: { project: CloudProject }) {
  return (
    <Section title="Activity">
      <Rows>
        {project.activity.map((a, i) => {
          const { who, verb } = activityLine(a);
          const Icon = a.action === "reveal" ? Eye : a.action === "set" ? Check : Minus;
          return (
            <div key={i} className="flex items-center gap-2.5 px-3.5 py-2.5">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={a.action === "reveal" ? 1.9 : 2} />
              <span className="min-w-0 flex-1 text-ui leading-4">
                {who} {verb}{" "}
                {a.names.map((n, j) => (
                  <span key={n}>
                    {j > 0 && ", "}
                    <span className="font-mono text-xs">{n}</span>
                  </span>
                ))}
              </span>
              <time dateTime={a.at} title={new Date(a.at).toLocaleString()} className="shrink-0 text-ui leading-4 text-muted-foreground">
                {ago(a.at)}
              </time>
            </div>
          );
        })}
      </Rows>
    </Section>
  );
}

// ── Detect again ────────────────────────────────────────────────────────────

/// Reads the repo, then offers what changed in each part still marked
/// Detected, ticked to apply; an edited part the repo now tells differently is
/// named and left as it is.
function DetectDialog({ org, project, onClose, onApplied }: { org: CloudOrg; project: CloudProject; onClose: () => void; onApplied: (project: CloudProject) => void }) {
  const [offer, setOffer] = useState<Detected | null>(null);
  const [ticked, setTicked] = useState<Part[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    invoke<Detected>("cloud_project_detect", { org: org.id, id: project.id, apply: null }, LOCAL)
      .then((d) => {
        if (!live) return;
        setOffer(d);
        setTicked(d.changes.map((c) => c.part));
      })
      .catch((e) => live && setError(errorText(e)));
    return () => {
      live = false;
    };
  }, [org.id, project.id]);

  const apply = () => {
    setBusy(true);
    setError(null);
    invoke<Detected>("cloud_project_detect", { org: org.id, id: project.id, apply: ticked }, LOCAL)
      .then((d) => onApplied(d.project))
      .catch((e) => {
        setError(errorText(e));
        setBusy(false);
      });
  };

  const changes = offer?.changes ?? [];
  const kept = offer?.kept ?? [];
  const title = !offer ? "Detect again" : changes.length ? `Detect again found ${changes.length} ${changes.length === 1 ? "change" : "changes"}` : "Nothing changed";
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className={cn(DIALOG, "max-w-[500px]")} showClose={false} dismissible={!busy}>
        <DialogHeader className="flex-row items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle className={DIALOG_TITLE}>{title}</DialogTitle>
            <DialogDescription className="leading-[17px]">
              {!offer
                ? `Reading ${project.repo} on GitHub…`
                : changes.length
                  ? "Only parts marked Detected change. Edited parts stay as they are."
                  : "The parts marked Detected already match the repo."}
            </DialogDescription>
          </div>
          <CloseButton onClick={onClose} disabled={busy} />
        </DialogHeader>
        {!offer && !error && <Spinner className="justify-self-center" />}
        {offer && (changes.length > 0 || kept.length > 0) && (
          <div className="flex flex-col overflow-clip rounded-lg bg-background [&>*+*]:border-t [&>*+*]:border-hairline">
            {changes.map((change) => {
              const on = ticked.includes(change.part);
              return (
                <label key={change.part} className="flex cursor-pointer items-start gap-2.5 p-3">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => setTicked((t) => (on ? t.filter((p) => p !== change.part) : [...t, change.part]))}
                    className="peer sr-only"
                  />
                  <span
                    aria-hidden
                    className={cn(
                      "mt-px flex size-4 shrink-0 items-center justify-center rounded-[4px] peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50",
                      on ? "bg-foreground" : "ring-1 ring-border ring-inset",
                    )}
                  >
                    {on && <Check className="size-2.5 text-background" strokeWidth={3.2} />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="text-xs leading-[15px] text-muted-foreground">{PART_LABELS[change.part]}</span>
                    {changeItems(change).map((item, i) => (
                      <ChangeLine key={i} item={item} />
                    ))}
                  </span>
                </label>
              );
            })}
            {kept.map((part) => (
              <div key={part} className="flex items-center gap-2.5 px-3 py-2.5">
                <Info className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.9} />
                <span className="min-w-0 flex-1 text-ui leading-4 text-muted-foreground">{keptLine(part)}</span>
              </div>
            ))}
          </div>
        )}
        {error && <p className="text-ui text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          {changes.length > 0 ? (
            <>
              <Button variant="outline" size="sm" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button size="sm" onClick={apply} disabled={busy || ticked.length === 0}>
                Apply {ticked.length} {ticked.length === 1 ? "change" : "changes"}
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={onClose}>
              Done
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

const Mono = ({ children, struck }: { children: ReactNode; struck?: boolean }) => (
  <span className={cn("font-mono text-xs leading-4", struck ? "text-muted-foreground line-through" : "text-foreground")}>{children}</span>
);

function ChangeLine({ item }: { item: ChangeItem }) {
  const row = "flex flex-wrap items-center gap-1.5 text-ui leading-4";
  switch (item.kind) {
    case "version":
      return (
        <span className={row}>
          {TOOL_LABELS[item.tool]}
          <span className="text-muted-foreground line-through">{versionLabel(item.from)}</span>→<span className="font-semibold">{versionLabel(item.to)}</span>
        </span>
      );
    case "tool_added":
      return (
        <span className={row}>
          New: <span className="font-semibold">{TOOL_LABELS[item.tool]}</span>
          {item.to && <span>{item.to}</span>}
        </span>
      );
    case "tool_removed":
      return (
        <span className={row}>
          No longer found: <span className="font-semibold">{TOOL_LABELS[item.tool]}</span>
        </span>
      );
    case "app_added":
      return (
        <>
          <span className={row}>
            New app: <span className="font-semibold">{item.app.name}</span>
          </span>
          {(["build", "test"] as const).map((field) => (
            <span key={field} className="flex gap-2">
              <span className="w-8 shrink-0 text-ui leading-4 text-muted-foreground">{field === "build" ? "Build" : "Test"}</span>
              <Mono>{item.app[field] || "none"}</Mono>
            </span>
          ))}
        </>
      );
    case "app_removed":
      return (
        <span className={row}>
          No longer found: <span className="font-semibold">{item.name}</span>
        </span>
      );
    case "command":
      return (
        <span className="flex flex-col gap-0.5">
          <span className="text-ui leading-4">
            {item.app}'s {item.field === "build" ? "Build" : "Test"} command
          </span>
          <Mono struck>{item.from || "none"}</Mono>
          <Mono>{item.to || "none"}</Mono>
        </span>
      );
    case "install":
      return (
        <span className="flex flex-col gap-0.5 whitespace-pre-wrap">
          <Mono struck>{item.from || "none"}</Mono>
          <Mono>{item.to || "none"}</Mono>
        </span>
      );
    case "env_added":
    case "env_removed":
      return (
        <span className={row}>
          {item.kind === "env_added" ? "New:" : "No longer listed:"}
          {item.names.map((n, i) => (
            <span key={n}>
              <Mono>{n}</Mono>
              {i < item.names.length - 1 && ","}
            </span>
          ))}
        </span>
      );
  }
}

// ── Remove ──────────────────────────────────────────────────────────────────

function RemoveDialog({ org, project, onClose, onRemoved }: { org: CloudOrg; project: CloudProject; onClose: () => void; onRemoved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const remove = () => {
    setBusy(true);
    invoke("cloud_project_remove", { org: org.id, id: project.id }, LOCAL)
      .then(onRemoved)
      .catch((e) => {
        setError(errorText(e));
        setBusy(false);
      });
  };
  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent
        className="max-w-[400px] grid-cols-[minmax(0,1fr)] gap-4 p-5"
        showClose={false}
        dismissible={!busy}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader className="gap-1.5">
          <DialogTitle className="text-[15px] leading-5 font-semibold">Remove {project.repo} from Cloud projects?</DialogTitle>
          <DialogDescription className="leading-[18px]">Its setup and base are deleted. Cloud tasks of this repo start from a bare machine.</DialogDescription>
        </DialogHeader>
        {error && <p className="text-ui text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button ref={cancel} variant="outline" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button size="sm" onClick={remove} disabled={busy} className="bg-destructive text-white hover:bg-destructive/90">
            Remove
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
