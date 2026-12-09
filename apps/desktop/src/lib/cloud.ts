import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useState, useSyncExternalStore } from "react";

import { trackFeature } from "@/lib/analytics";
import { channel } from "@/lib/channel";
import { SIGN_IN_NAME } from "@/lib/cloudAccounts";
import { setPlace, showTerminal } from "@/lib/terminalUi";
import { adoptTerminal } from "@/lib/terminals";
import { cloudServer, remoteServers, subscribeServers } from "@/lib/servers";
import { invoke, listen, LOCAL, qualify, qualifyPaths, type ServerId } from "@/lib/transport";
import type { Attachment, CloudInfo, CloudMachine, Harness, Project, TerminalInfo, WorkStatus } from "@/types/events";

/// Wain Cloud (#256): a task can run on a machine of its own, started for it
/// and paid by the organization holding its repo. The server does the work
/// (`cloud_state`, `place_cloud_task`); this holds what the composer, the task
/// header and the start card draw from it.

let info: CloudInfo = { on: false, error: null };
let started = false;
const changed = channel<void>();

function start() {
  if (started) return;
  started = true;
  let heard = false;
  void listen<CloudInfo>("cloud_changed", ({ payload, server }) => {
    if (server !== LOCAL) return;
    heard = true;
    info = payload;
    changed.emit();
  }).then(() =>
    invoke<CloudInfo>("cloud_info", {}, LOCAL)
      .then((now) => {
        if (heard) return;
        info = now;
        changed.emit();
      })
      .catch(() => {}),
  );
  void listen<StepEvent>("cloud_task_step", ({ payload, server }) => {
    if (server === LOCAL) noteStep(payload);
  });
}

function subscribe(listener: () => void): () => void {
  start();
  const off = changed.subscribe(listener);
  const offServers = subscribeServers(listener);
  return () => {
    off();
    offServers();
  };
}

export function useCloud(): CloudInfo {
  const read = () => info;
  return useSyncExternalStore(subscribe, read, read);
}

/// Signed in to Wain: the only state in which Cloud can be asked anything.
export const cloudReady = (cloud: CloudInfo = info): boolean => cloud.on;

export { cloudServer as isCloud } from "@/lib/servers";

/// The `owner/repo` a project's remote names on GitHub, which is what a cloud
/// machine clones. Any other remote has nothing to clone from there.
export function githubSlug(remote: string | null | undefined): string | null {
  return remote?.match(/^github\.com\/([^/]+\/[^/]+)$/)?.[1] ?? null;
}

// ── what the picker draws ─────────────────────────────────────────────────────

export type CloudSize = { id: string; name: string; vcpu: number; memoryGb: number; perHourCents: number };
export type Refusal = { code: string; message: string };
export type CloudOrgState = {
  id: string;
  slug: string;
  name: string;
  plan: { id: string; name: string };
  trial: { open: boolean; on: boolean };
  leftCents: number;
  awake: number;
  awakeCap: number;
  largest: string;
  /// Owner or admin: who gets See plans and Connect GitHub.
  manage: boolean;
  /// At the 80% warning: the row says "80% used". Absent from an older site.
  low?: boolean;
  /// Sizes above the plan, each with the plan it needs.
  blocked: Record<string, string>;
  refused: Refusal | null;
  /// May run a bot on its own Cloud machine (#258): Plus or Pro. Absent from
  /// a site older than bots on Cloud, which offers none.
  bots?: boolean;
  /// The size a new bot on Cloud here starts at.
  botSize?: string;
};
/// `cloud_state`'s answer, as the server passes the site's on.
export type CloudState = {
  signedIn: boolean;
  site?: string | null;
  sizes: CloudSize[];
  defaultSize: string | null;
  lastSize: string | null;
  /// The size last picked on the reader's own Boat (#260).
  lastBoatSize?: string | null;
  orgs: CloudOrgState[];
  repo: { slug: string; owner: string; orgIds: string[]; refused: Refusal | null; payer?: string | null } | null;
};

/// Read again after this long, since a balance moves while the menu is shut.
const STALE_MS = 30_000;
const states = new Map<string, { at: number; state: CloudState | null }>();
const loading = new Set<string>();

/// Asks the server for the picker's state for `repo`, at most once per
/// `STALE_MS` unless `fresh`. A refusal reads as no Cloud row at all: the site
/// has no Cloud, or not for this account. `ORGS_ALONE` asks with no repo, as
/// a bot's machine has none.
export async function loadCloudState(repo: string, fresh = false): Promise<void> {
  const held = states.get(repo);
  if (loading.has(repo) || (!fresh && held && Date.now() - held.at < STALE_MS)) return;
  loading.add(repo);
  try {
    const state = await invoke<CloudState>("cloud_state", repo ? { repo } : {}, LOCAL).catch(() => null);
    states.set(repo, { at: Date.now(), state });
    changed.emit();
  } finally {
    loading.delete(repo);
  }
}

/// The picker's state for `repo`, loaded on first use. `null` while none has
/// come back, and where Cloud is not offered.
export function useCloudState(repo: string | null): CloudState | null {
  const on = useCloud().on;
  useEffect(() => {
    if (repo !== null && on) void loadCloudState(repo);
  }, [repo, on]);
  const read = () => (repo !== null && on ? (states.get(repo)?.state ?? null) : null);
  return useSyncExternalStore(subscribe, read, read);
}

export const ORGS_ALONE = "";

/// The picker's state for a bot's machine: the orgs alone, loaded on first use.
export const useBotCloudState = (): CloudState | null => useCloudState(ORGS_ALONE);

/// What the Cloud row is for one repo: not drawn, picked from (one payer, or
/// several to choose between), or greyed with why and what can be done.
export type CloudRow =
  | { kind: "hidden" }
  | { kind: "one"; org: CloudOrgState }
  | { kind: "many"; orgs: CloudOrgState[] }
  | { kind: "greyed"; org: CloudOrgState | null; reason: string; action: CloudAction | null };
export type CloudAction =
  | { kind: "plans"; label: "See plans" | "Try Cloud: $5 free"; org: CloudOrgState }
  | { kind: "github"; org: CloudOrgState };

/// Reads the server's answer into the row the picker draws.
export function cloudRow(state: CloudState | null): CloudRow {
  if (!state?.signedIn || !state.repo || !state.sizes.length) return { kind: "hidden" };
  const { repo } = state;
  if (repo.refused) {
    // Only a manager can connect an owner, so the button goes to an org they run.
    const manages = state.orgs.find((o) => o.manage) ?? null;
    return {
      kind: "greyed",
      org: manages ?? state.orgs[0] ?? null,
      reason: repo.refused.message,
      action: manages ? { kind: "github", org: manages } : null,
    };
  }
  const payers = state.orgs.filter((o) => repo.orgIds.includes(o.id));
  if (!payers.length) return { kind: "hidden" };
  if (payers.length > 1) return { kind: "many", orgs: payers };
  const org = payers[0];
  if (!org.refused) return { kind: "one", org };
  const plans = org.refused.code === "no_plan" && org.manage;
  return {
    kind: "greyed",
    org,
    reason: org.refused.message,
    action: plans ? { kind: "plans", label: org.trial.open ? "Try Cloud: $5 free" : "See plans", org } : null,
  };
}

/// "$31.20" from cents.
export const money = (cents: number): string => `$${(Math.max(0, cents) / 100).toFixed(2)}`;

/// "Plus · $31.20 left", or "Free trial · $0.90 left" while the trial runs.
export const orgLine = (org: CloudOrgState): string =>
  `${org.trial.on ? "Free trial" : org.plan.name} · ${money(org.leftCents)} left`;

/// `{vcpu, gb}` out of a size id like `8cpu-16gb`, which is all a listing names.
export function sizeParts(size: string): { vcpu: number; gb: number } | null {
  const m = size.match(/^(\d+)cpu-(\d+)gb$/);
  return m ? { vcpu: Number(m[1]), gb: Number(m[2]) } : null;
}

/// "8 vCPU · 16 GB", or the id itself for a size this build cannot spell.
export function sizeLabel(size: string): string {
  const parts = sizeParts(size);
  return parts ? `${parts.vcpu} vCPU · ${parts.gb} GB` : size;
}

/// The size a new pick starts on: the last one picked, where this org may
/// have it, else the plan's default.
export function startingSize(state: CloudState, org: CloudOrgState): string {
  const last = state.lastSize;
  if (last && state.sizes.some((s) => s.id === last) && !org.blocked[last]) return last;
  return state.defaultSize ?? state.sizes[0]?.id ?? "4cpu-8gb";
}

// ── the pick ──────────────────────────────────────────────────────────────────

/// Cloud picked for the next new task in `repo`: who pays and how big, or
/// with `host` the reader's own Boat (#260), which Boat bills and `org`'s
/// GitHub access clones.
export type CloudPick = { repo: string; org: CloudOrgState; size: string; host?: "boat" };
let pick: CloudPick | null = null;

export function setCloudPick(next: CloudPick | null) {
  if (pick === next) return;
  pick = next;
  changed.emit();
}

/// The pick, where it is for this project's repo; another repo's pick says
/// nothing about this one, whose payer may differ.
export function cloudPickFor(remote: string | null | undefined): CloudPick | null {
  const slug = githubSlug(remote);
  return slug && pick?.repo === slug && cloudReady() ? pick : null;
}

export function useCloudPick(remote: string | null | undefined): CloudPick | null {
  return useSyncExternalStore(subscribe, () => cloudPickFor(remote));
}

/// Whether a new task in `path` goes to a cloud machine of its own: Cloud is
/// picked for its repo.
export function onCloud(projects: Project[], path: string | null): boolean {
  const project = path ? projects.find((p) => p.path === path) : undefined;
  return !!project && !!cloudPickFor(project.remote);
}

/// "2 unpushed commits and 3 changed files": what a checkout holds that
/// GitHub doesn't, or `null` for nothing. A branch never pushed counts what it
/// holds beyond the default branch.
export function unpushedWork(work: WorkStatus | null): string | null {
  if (!work) return null;
  const commits = work.upstream ? work.ahead : (work.aheadOfBase ?? 0);
  const parts = [
    commits && `${commits} unpushed ${commits === 1 ? "commit" : "commits"}`,
    changedFiles(work.dirty),
  ].filter(Boolean);
  return parts.length ? parts.join(" and ") : null;
}

/// The Cloud confirmation counts files without making a claim about published commits.
export function changedFiles(count: number): string {
  return count > 0 ? `${count} changed ${count === 1 ? "file" : "files"}` : "";
}

/// "2 unpushed commits and 3 changed files on This Mac won't come along.":
/// the line under the picker while Cloud is picked (F1).
export function leftBehind(work: WorkStatus | null, machine: string): string | null {
  const lost = unpushedWork(work);
  return lost && `${lost} on ${machine} won't come along.`;
}

/// The settle waiting on the reader, with what its machine would take along.
let settleAsk: { lost: string; resolve: (go: boolean) => void } | null = null;

/// Asks whether to settle a Cloud task whose machine holds `lost`; answers
/// whether to go ahead. A second ask while one is up answers the first no.
export function askSettle(lost: string): Promise<boolean> {
  settleAsk?.resolve(false);
  return new Promise((resolve) => {
    settleAsk = { lost, resolve };
    changed.emit();
  });
}

export function answerSettle(go: boolean) {
  const ask = settleAsk;
  if (!ask) return;
  settleAsk = null;
  changed.emit();
  ask.resolve(go);
}

export function useSettleAsk(): { lost: string } | null {
  return useSyncExternalStore(subscribe, () => settleAsk);
}

// ── a task's start ────────────────────────────────────────────────────────────

export type StartStep = "machine" | "clone" | "agent";
export type StepState = "waiting" | "running" | "done" | "failed";
type StepEvent = { sessionId: string | null; repo: string; step: "machine" | "clone"; state: StepState; message: string | null };

/// A new task getting its machine: what the start card and the header draw,
/// and what Retry sends again. Lives until the task's first send lands.
export type CloudStart = {
  sessionId: string;
  repo: string;
  size: string;
  org: { id: string; name: string };
  host?: "boat";
  /// The agent the task starts, named by the card's last step.
  harness: Harness;
  /// The project's path here, which the task belongs to until it is placed.
  projectPath: string;
  steps: Record<StartStep, { state: StepState; since: number; took: number | null }>;
  error: string | null;
  /// The provisional prompt's id, whose bubble says it is waiting.
  eventId: string | null;
  message: string;
  attachments: Attachment[];
  baseRef: string | null;
  /// The machine and checkout once placed, so a Retry after the agent failed
  /// to start reuses them rather than starting another.
  placed: Placed | null;
  /// The agent waits on the reader's own sign-in on the machine (#257): the
  /// card asks, its sign-in runs in the task's Terminal tab, or the reader
  /// declined it and the prompt still waits.
  signIn: "needed" | "signing_in" | "declined" | null;
  /// Why Sign in couldn't start, under the card.
  signInError: string | null;
};

const startsById = new Map<string, CloudStart>();

const fresh = (state: StepState = "waiting") => ({ state, since: Date.now(), took: null });

/// Opens (or reopens, for Retry) a task's start, every step waiting but the first.
export function beginStart(start: Omit<CloudStart, "steps" | "error" | "signIn" | "signInError">) {
  startsById.set(start.sessionId, {
    ...start,
    error: null,
    signIn: null,
    signInError: null,
    steps: { machine: fresh("running"), clone: fresh(), agent: fresh() },
  });
  changed.emit();
}

/// Moves one step, stamping how long a finished one took.
export function setStep(sessionId: string, step: StartStep, state: StepState) {
  const start = startsById.get(sessionId);
  if (!start) return;
  const was = start.steps[step];
  if (was.state === state) return;
  const now = Date.now();
  const took = state === "done" ? now - was.since : was.took;
  startsById.set(sessionId, {
    ...start,
    steps: { ...start.steps, [step]: { state, since: state === "running" ? now : was.since, took } },
  });
  changed.emit();
}

function noteStep({ sessionId, step, state, message }: StepEvent) {
  if (!sessionId || !startsById.has(sessionId)) return;
  setStep(sessionId, step, state);
  // The clone starts the moment the machine is done; the server says so too,
  // but a step drawn idle between the two would flicker.
  if (step === "machine" && state === "done") setStep(sessionId, "clone", "running");
  if (state === "failed" && message) failStart(sessionId, message);
}

/// The start failed: the running step crosses out and the line says why.
export function failStart(sessionId: string, message: string) {
  const start = startsById.get(sessionId);
  if (!start) return;
  const steps = { ...start.steps };
  for (const key of Object.keys(steps) as StartStep[]) {
    if (steps[key].state === "running") steps[key] = { ...steps[key], state: "failed" };
  }
  startsById.set(sessionId, { ...start, steps, error: message });
  changed.emit();
}

export function notePlaced(sessionId: string, placed: Placed) {
  const start = startsById.get(sessionId);
  if (!start) return;
  startsById.set(sessionId, { ...start, placed });
  changed.emit();
}

function patchStart(sessionId: string, patch: Partial<CloudStart>) {
  const start = startsById.get(sessionId);
  if (!start) return;
  startsById.set(sessionId, { ...start, ...patch });
  changed.emit();
}

/// One agent's sign-in on a Cloud machine, as `cloud_agent_sign_ins` reads it.
type AgentSignIn = { harness: Harness; way: "key" | "machine" | null; signingIn: boolean; needed: boolean };

/// Whether `harness` on `machine` can't start a task until the reader signs
/// it in: no key there and signed out. A status that can't be read asks
/// nothing; the machine refuses the send itself if it must.
export async function needsSignIn(machine: ServerId, harness: Harness): Promise<boolean> {
  if (!SIGN_IN_NAME[harness]) return false;
  return !!(await signInOf(machine, harness))?.needed;
}

/// How `harness` signs in on `machine` now, or null where that can't be read.
async function signInOf(machine: ServerId, harness: Harness): Promise<AgentSignIn | null> {
  const all = await invoke<AgentSignIn[]>("cloud_agent_sign_ins", {}, machine).catch(() => null);
  return all?.find((a) => a.harness === harness) ?? null;
}

/// A connect to `machine`. `agent_sign_in` is never logged, so one sent while
/// the connection was down is gone: ask again for each start there still
/// signing in. Signed in sends its prompt (`onSigned`); a login no longer
/// running puts the card back. A status that can't be read changes nothing.
export async function recheckSignIns(machine: ServerId, onSigned: (sessionId: string) => void) {
  for (const start of [...startsById.values()]) {
    if (start.signIn !== "signing_in" || start.placed?.machine !== machine) continue;
    const now = await signInOf(machine, start.harness);
    if (!now || startsById.get(start.sessionId)?.signIn !== "signing_in") continue;
    if (now.way) onSigned(start.sessionId);
    else if (!now.signingIn) askSignIn(start.sessionId);
  }
}

/// Shows the sign-in card under a held prompt.
export const askSignIn = (sessionId: string) => patchStart(sessionId, { signIn: "needed", signInError: null });

/// Sign in with Claude (or ChatGPT): starts the agent's own login on the
/// machine, in a private terminal the task's Terminal tab shows, and opens
/// Claude's page in the browser. How it ends arrives as `agent_sign_in`. An
/// agent the machine says is signed in already sends the prompt (`onSigned`).
export async function startSignIn(sessionId: string, onSigned: (sessionId: string) => void): Promise<void> {
  const start = startsById.get(sessionId);
  if (!start?.placed) return;
  const machine = start.placed.machine;
  patchStart(sessionId, { signIn: "signing_in", signInError: null });
  trackFeature("cloud_sign_in_started");
  try {
    const { terminal, url } = await invoke<{ terminal: TerminalInfo | null; url: string | null }>(
      "cloud_agent_sign_in",
      { harness: start.harness, sessionId },
      machine,
    );
    if (!terminal) return onSigned(sessionId);
    adoptTerminal(terminal, machine);
    setPlace(terminal.id, "tab");
    showTerminal(sessionId, terminal.id);
    if (url) void openUrl(url).catch(console.error);
  } catch (e) {
    patchStart(sessionId, { signIn: "needed", signInError: e instanceof Error ? e.message : String(e) });
  }
}

/// The card's ×: no sign-in now. The prompt keeps waiting, and the machine
/// ends a login under way and counts the decline.
export function declineSignIn(sessionId: string) {
  const start = startsById.get(sessionId);
  if (!start) return;
  patchStart(sessionId, { signIn: "declined", signInError: null });
  if (start.placed) void invoke("cloud_agent_sign_in_cancel", { harness: start.harness }, start.placed.machine).catch(() => {});
}

/// A sign-in ended without signing in: the card asks again.
export function signInEnded(sessionId: string) {
  if (startsById.get(sessionId)?.signIn === "signing_in") askSignIn(sessionId);
}

/// The first send landed: the task is an ordinary one from here.
export function endStart(sessionId: string) {
  if (startsById.delete(sessionId)) changed.emit();
}

export const startOf = (sessionId: string | null | undefined): CloudStart | null =>
  (sessionId && startsById.get(sessionId)) || null;

export function useCloudStart(sessionId: string | null | undefined): CloudStart | null {
  return useSyncExternalStore(subscribe, () => startOf(sessionId));
}

/// The start the prompt `eventId` waits on, while its task's machine starts
/// or its agent waits on a sign-in.
export function useWaitsOnCloud(eventId: string | undefined): CloudStart | null {
  return useSyncExternalStore(subscribe, () => {
    if (!eventId) return null;
    for (const start of startsById.values()) if (start.eventId === eventId) return start;
    return null;
  });
}

/// What `place_cloud_task` answers.
export type Placed = { machine: ServerId; path: string; projects: Project[] };

/// Starts the task's machine and clones its repo there, through the server,
/// which tells each step as `cloud_task_step`. The server answers in the
/// machine's own paths, so they are named as the machine's here.
export async function placeCloudTask(args: {
  repo: string;
  org: string;
  size: string;
  task: string;
  agent: string;
  sessionId: string;
  host?: "boat";
}): Promise<Placed> {
  const placed = await invoke<Placed>("place_cloud_task", { ...args, device: "desktop" }, LOCAL);
  return {
    machine: placed.machine,
    path: qualify(placed.path, placed.machine),
    projects: qualifyPaths(placed.projects, placed.machine) as Project[],
  };
}

// ── a task's machine ─────────────────────────────────────────────────────────

/// The phase a task's header draws: the site's, or a client's own while its
/// wake is out, or the start's while there is no machine yet.
export type MachinePhase =
  | "unreachable"
  | "starting"
  | "failed"
  | "awake"
  | "paused"
  | "out_of_time"
  | "waking"
  | "saved"
  | "restoring"
  | "deleted";

/// The machine row a cloud server's listing holds, or `null` off Cloud.
export function machineOf(server: ServerId): CloudMachine | null {
  return remoteServers().find((s) => s.id === server && s.cloud)?.cloudMachine ?? null;
}

/// The header's phase for a machine, from the site's and whether its wake is out.
export function phaseOf(machine: CloudMachine, waking: boolean): MachinePhase {
  if (machine.phase === "deleted") return "deleted";
  if (machine.unreachable) return "unreachable";
  if (machine.phase === "saved") return waking ? "restoring" : "saved";
  if (machine.phase === "paused") {
    if (waking) return "waking";
    return machine.pausedFor === "no_credit" ? "out_of_time" : "paused";
  }
  return machine.state === "starting" ? "starting" : "awake";
}

export const PHASE_LABEL: Record<MachinePhase, string> = {
  unreachable: "Can't reach",
  starting: "Starting",
  failed: "Couldn't start",
  awake: "Awake",
  paused: "Paused",
  out_of_time: "Paused: out of Cloud time",
  waking: "Waking",
  saved: "Saved",
  restoring: "Restoring",
  deleted: "Deleted",
};

/// "2 h 10 min", "4 min", "40 s".
export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

/// Time awake and cost so far, counted on from the listing at the open run's
/// rate, so the menu moves between listings.
export function spentSince(machine: CloudMachine, listedAt: number | null, now: number): { seconds: number; cents: number } {
  const extra = machine.phase === "awake" && listedAt ? Math.max(0, (now - listedAt) / 1000) : 0;
  return {
    seconds: machine.seconds + extra,
    cents: machine.cents + (extra / 3600) * (machine.perHourCents ?? 0),
  };
}

/// "Awake 2 h 10 min · $0.43", or no cost on a Boat, which bills it.
export const awakeLine = (seconds: number, cents: number | null): string =>
  cents === null ? `Awake ${duration(seconds)}` : `Awake ${duration(seconds)} · ${money(cents)}`;

/// Whether a machine is on the reader's own Boat rather than Wain Cloud.
export const onBoat = (machine: CloudMachine | null | undefined): boolean => machine?.host === "boat";

/// "31 Jan" for a date in this year, "31 Jan 2027" otherwise.
export function shortDate(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" };
  if (d.getFullYear() !== now.getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString("en-GB", opts);
}

/// The line over a saved task's composer while its org pays nothing, or a
/// deleted task's line in place of the composer. `null` for anything else.
export function machineBanner(machine: CloudMachine | null, now = new Date()): { tone: "warn" | "gone"; text: string } | null {
  if (!machine) return null;
  const org = machine.org.name;
  if (machine.phase === "deleted" && machine.deletedAt) {
    return machine.deletedFor === "lapsed"
      ? { tone: "gone", text: `Deleted on ${shortDate(machine.deletedAt, now)}: ${org} had no Cloud plan or credit for 30 days.` }
      : { tone: "gone", text: `Deleted on ${shortDate(machine.deletedAt, now)}.` };
  }
  if (machine.deletesAt) {
    return { tone: "warn", text: `${org} has no Cloud plan or credit. This task will be deleted on ${shortDate(machine.deletesAt, now)}.` };
  }
  return null;
}

/// Disk use at or past this share is full: the line says so.
const FULL = 0.99;

/// "The disk is full (200 GB).", or `null` with room left.
export function diskLine(disk: { usedBytes: number; totalBytes: number } | null | undefined): string | null {
  if (!disk || !disk.totalBytes || disk.usedBytes / disk.totalBytes < FULL) return null;
  return `The disk is full (${Math.round(disk.totalBytes / 1e9)} GB).`;
}

/// How often an open Cloud task asks its machine how full its disk is.
const DISK_EVERY_MS = 60_000;

/// The disk-full line for the Cloud task on `server`, read off its machine's
/// idle report while the chat is on screen. `null` with room left, off Cloud,
/// and while the machine is paused.
export function useCloudDisk(server: ServerId | null, active: boolean): string | null {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    setLine(null);
    if (!server || !active || !cloudServer(server)) return;
    let live = true;
    const read = () =>
      invoke<{ disk?: { usedBytes: number; totalBytes: number } | null }>("machine_idle", {}, server)
        .then((report) => live && setLine(diskLine(report.disk)))
        .catch(() => {});
    void read();
    const every = setInterval(read, DISK_EVERY_MS);
    return () => {
      live = false;
      clearInterval(every);
    };
  }, [server, active]);
  return line;
}

/// Wakes a paused or saved task's machine through the server, which answers
/// once it is awake.
export const wakeCloudMachine = (id: string) => invoke<{ phase: string }>("wake_cloud_machine", { id }, LOCAL);

/// GitHub's install page for connecting `org`'s owner, the same call
/// Settings → Cloud makes. Only a web page is ever opened from it.
export const githubConnectUrl = async (org: string) => {
  const { url } = await invoke<{ url: string }>("cloud_github_connect", { org }, LOCAL);
  if (!url?.startsWith("https://")) throw new Error("Wain Cloud gave no GitHub page.");
  return url;
};

/// The org's Billing page on the site, where its plan is picked.
export const plansUrl = (site: string, org: CloudOrgState) => `${site.replace(/\/$/, "")}/app/${org.slug}/billing`;

