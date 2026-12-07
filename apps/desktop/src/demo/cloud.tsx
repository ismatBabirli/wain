// The whole app on Wain Cloud (#256), in a plain browser: one real `wain-serve`
// stands in for This Mac, and two or more others are spare cloud machines, one
// handed to each task as it starts. Tauri's IPC is mocked, and the page answers
// what the Mac's server asks the site in Rust (`cloud_state`,
// `place_cloud_task`, `wake_cloud_machine`) from a faked control plane, seeded
// by `?orgs=`. A panel in the corner moves a machine through its states.
//
//   T=$(openssl rand -hex 32)          # one serve token, as the control plane derives
//   for h in mac c1 c2; do mkdir -p /tmp/wain-cloud/$h && echo $T > /tmp/wain-cloud/$h/serve-token; done
//   WAIN_HOME=/tmp/wain-cloud/mac wain-serve --port 7320 &
//   WAIN_HOME=/tmp/wain-cloud/c1  wain-serve --port 7321 &
//   WAIN_HOME=/tmp/wain-cloud/c2  wain-serve --port 7322 &
//   open "/demo/cloud.html?serveToken=$T&machines=7321,7322"
//
// Attach a project with a GitHub remote on This Mac, pick Cloud in the machine
// picker and send. A clone onto a cloud machine runs `gh repo clone` for real,
// into `~/wain/<repo>`, which every machine here shares.
//
// `?orgs=` seeds who can pay: `one` (the default), `two`, `free`, `noplan`,
// `trial`, `out`, `cap`, `nogithub`. `&signedOut` draws no Cloud at all.
// `&pace=5` stretches each faked wait five times, to catch a start's steps.
// `?boat=` connects the reader's own Boat (#260): `connected`, `key_refused`,
// `sign_in_ended`, `unreachable` or `none`; without it the Boat is never
// connected and draws nothing in the picker. `&base` gives every org a
// ready base for the repo, for the notice a Boat pick draws over the composer.

import { emit } from "@tauri-apps/api/event";
import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React, { useSyncExternalStore } from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import { channel } from "@/lib/channel";
import { connect, type Socket } from "@/demo/serveSocket";
import type { CloudState } from "@/lib/cloud";
import type { BoatAccount, BoatState } from "@/lib/cloudBoat";
import type { CloudInfo, CloudMachine, Project, ServerInfo } from "@/types/events";

const query = new URLSearchParams(location.search);
const token = query.get("serveToken") ?? "";

const PACE = Number(query.get("pace") ?? 1) || 1;
/// How long a faked resume takes, standing in for boat's minutes.
const WAKE_MS = 3000 * PACE;

const local = connect(
  `ws://127.0.0.1:${query.get("local") ?? "7320"}`,
  token,
  (event, payload) => void emit(event, payload),
  () => {},
);

type State = "running" | "stopped" | "starting";
type Phase = "awake" | "paused" | "out_of_time" | "saved" | "deleted";
type Machine = {
  sandbox: string;
  state: State;
  /// Handed to a task. A spare one is no machine yet, and lists as none.
  listed: boolean;
  info: ServerInfo;
  conn: Socket;
  /// Whether the socket is meant to be open. `connect` opens one on its own,
  /// and asking it to open twice leaves two.
  wanted: boolean;
  /// The site's view of it, once handed to a task.
  view: CloudMachine | null;
  diskFull: boolean;
};

const machines: Machine[] = [];
let cloud: CloudInfo = { on: !query.has("signedOut"), error: null };
const changed = channel<void>();

const announce = () => {
  void emit(
    "servers_changed",
    listed().map((m) => m.info),
  );
  changed.emit();
};

/// `servers.rs`'s row for it: a stopped machine reads as a stopped boat row.
function setState(m: Machine, state: State) {
  m.state = state;
  const phase = state === "running" ? "running" : state === "stopped" ? "stopped" : "resuming";
  m.info = {
    ...m.info,
    boat: { phase, stopsAt: null, warning: false, note: null },
    cloudMachine: m.view,
    cloudListedAt: Date.now(),
  };
  const want = state === "running" && cloud.on;
  if (want !== m.wanted) m.conn.setOn(want);
  m.wanted = want;
  announce();
}

const waitUp = (m: Machine) =>
  new Promise<void>((resolve) => {
    const check = () => (m.info.status === "connected" ? resolve() : setTimeout(check, 200));
    check();
  });

/// The control plane's resume, then boat's minutes, then the server answering.
async function resume(m: Machine) {
  if (m.info.status === "connected") return;
  if (m.state !== "starting") {
    setState(m, "starting");
    // A saved machine is restored, slower than a wake.
    await new Promise((r) => setTimeout(r, m.view?.phase === "saved" ? WAKE_MS * 2 : WAKE_MS));
    if (m.view) m.view = { ...m.view, phase: "awake", state: "running", pausedFor: null, perHourCents: perHour(m.view.size) };
    setState(m, "running");
  }
  await waitUp(m);
}

const listed = () => machines.filter((m) => m.listed);
/// The panel's switch: the next start fails with the site's line for it.
const FAILURES: Record<string, string> = {
  busy: "Cloud is busy. Try again in a minute.",
  cap: "Plorigo has 10 of 10 Cloud machines awake.",
};
let failNext: string | null = null;
const kept = new Map<string, unknown>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const perHour = (size: string) => ({ "2cpu-4gb": 5, "4cpu-8gb": 10, "8cpu-16gb": 20 })[size] ?? 10;

/// The reader's Boat as `?boat=` seeds it, as `cloud_boat` answers.
const boatAccount = (over: Partial<BoatAccount> = {}): BoatAccount => ({
  way: "key",
  account: { id: "acct_demo", name: "plorigo-boat" },
  broken: null,
  unreachable: false,
  checkedAt: new Date().toISOString(),
  connectedAt: new Date().toISOString(),
  sizes: ["2cpu-4gb", "4cpu-8gb", "8cpu-16gb"],
  tasks: [],
  ...over,
});
let boat: BoatState = {
  signIn: true,
  available: true,
  boat: (() => {
    switch (query.get("boat")) {
      case null:
      case "none":
        return null;
      case "key_refused":
        return boatAccount({ broken: { reason: "key_refused", message: "Boat refused the key. It may have been revoked." }, sizes: null });
      case "sign_in_ended":
        return boatAccount({ way: "sign_in", broken: { reason: "sign_in_ended", message: "Your Boat sign-in ended." }, sizes: null });
      case "unreachable":
        return boatAccount({ unreachable: true, sizes: null });
      default:
        return boatAccount();
    }
  })(),
};
const boatTasks = () =>
  listed()
    .filter((m) => m.view?.host === "boat")
    .map((m) => ({ id: m.sandbox, repo: m.view!.repo, title: m.info.name, state: m.view!.phase }));
const boatNow = (): BoatState => (boat.boat ? { ...boat, boat: { ...boat.boat, tasks: boatTasks() } } : boat);

/// The orgs `?orgs=` seeds, as `cloud_state` answers for `repo`.
function cloudState(repo: string): CloudState {
  const owner = repo.split("/")[0];
  const base = {
    plan: { id: "plus", name: "Plus" },
    trial: { open: false, on: false },
    leftCents: 3120,
    awake: 1,
    awakeCap: 10,
    largest: "8cpu-16gb",
    manage: true,
    blocked: {} as Record<string, string>,
    refused: null as { code: string; message: string } | null,
  };
  const plorigo = { ...base, id: "org_plorigo", slug: "plorigo", name: "Plorigo" };
  const chatale = {
    ...base,
    id: "org_chatale",
    slug: "chatale-ai",
    name: "Chatale AI",
    plan: { id: "free", name: "Free" },
    trial: { open: false, on: true },
    leftCents: 90,
    largest: "4cpu-8gb",
    blocked: { "8cpu-16gb": "Plus and up" },
  };
  const side = {
    ...base,
    id: "org_side",
    slug: "side-projects",
    name: "Side Projects",
    plan: { id: "free", name: "Free" },
    leftCents: 0,
    refused: { code: "no_plan", message: "No plan on Side Projects" },
  };
  const orgs = (() => {
    switch (query.get("orgs")) {
      case "two":
        return [plorigo, chatale];
      case "free":
        return [chatale];
      case "noplan":
        return [side];
      case "trial":
        return [{ ...side, trial: { open: true, on: false } }];
      case "out":
        return [{ ...plorigo, leftCents: 0, refused: { code: "out_of_time", message: "Plorigo is out of Cloud time" } }];
      case "cap":
        return [{ ...plorigo, awake: 10, refused: { code: "machine_cap", message: "Plorigo has 10 of 10 Cloud machines awake." } }];
      default:
        return [plorigo];
    }
  })();
  const github = query.get("orgs") !== "nogithub";
  return {
    signedIn: cloud.on,
    site: "http://localhost:3000",
    sizes: [
      { id: "2cpu-4gb", name: "2 vCPU · 4 GB", vcpu: 2, memoryGb: 4, perHourCents: 5 },
      { id: "4cpu-8gb", name: "4 vCPU · 8 GB", vcpu: 4, memoryGb: 8, perHourCents: 10 },
      { id: "8cpu-16gb", name: "8 vCPU · 16 GB", vcpu: 8, memoryGb: 16, perHourCents: 20 },
    ],
    defaultSize: "4cpu-8gb",
    lastSize: null,
    orgs,
    repo: {
      slug: repo,
      owner,
      orgIds: github ? orgs.map((o) => o.id) : [],
      refused: github ? null : { code: "no_org", message: `Connect ${owner}'s GitHub to use Cloud.` },
      payer: null,
    },
  };
}

/// `place_cloud_task`, as the Mac's server runs it: the site starts a machine
/// (a spare `wain-serve` here), then the repo is cloned on it. Each step is told.
async function place(a: Record<string, unknown>) {
  const repo = String(a.repo);
  const step = (which: string, state: string, message: string | null = null) =>
    void emit("cloud_task_step", { sessionId: a.sessionId ?? null, repo, step: which, state, message });
  step("machine", "running");
  await sleep(1500 * PACE);
  if (failNext) {
    const line = FAILURES[failNext];
    failNext = null;
    changed.emit();
    step("machine", "failed", line);
    throw line;
  }
  const spare = machines.find((m) => !m.listed);
  if (!spare) {
    step("machine", "failed", "No spare wain-serve left in this demo.");
    throw "No spare wain-serve left in this demo.";
  }
  const size = String(a.size ?? "4cpu-8gb");
  const org = cloudState(repo).orgs.find((o) => o.id === a.org) ?? cloudState(repo).orgs[0];
  spare.listed = true;
  const onBoat = a.host === "boat";
  spare.view = {
    id: spare.sandbox,
    repo,
    size,
    state: "starting",
    phase: "awake",
    pausedFor: null,
    host: onBoat ? "boat" : "cloud",
    unreachable: null,
    seconds: 0,
    cents: 0,
    perHourCents: onBoat ? null : perHour(size),
    org: { id: org.id, name: org.name },
    deletesAt: null,
    deletedAt: null,
    deletedFor: null,
    bot: null,
  };
  setState(spare, "starting");
  await sleep(WAKE_MS);
  spare.view = { ...spare.view, state: "running" };
  setState(spare, "running");
  await waitUp(spare);
  step("machine", "done");
  step("clone", "running");
  await sleep(1000 * PACE);
  try {
    const projects = (await spare.conn.call("clone_github_repo", { slug: repo })) as Project[];
    step("clone", "done");
    const name = repo.split("/")[1];
    const project = projects.find((p) => p.path.endsWith(`/${name}`));
    if (!project) throw "the machine didn't list it afterwards";
    return { machine: spare.info.id, path: project.path, projects };
  } catch (e) {
    const line = `Couldn't clone ${repo}: ${e}`;
    step("clone", "failed", line);
    throw line;
  }
}

/// A Boat machine Wain can't use now, as the site lists it after Remove only.
function setUnreachable(m: Machine, on: boolean) {
  if (!m.view) return;
  m.view = { ...m.view, unreachable: on ? { code: "boat_not_connected", message: "Can't reach your Boat." } : null };
  setState(m, m.state);
}

/// Moves a task's machine as the site would, for the header's states.
function setPhase(m: Machine, phase: Phase | "deletes_soon") {
  if (!m.view) return;
  const day = 86_400_000;
  if (phase === "deletes_soon") {
    m.view = { ...m.view, phase: "saved", deletesAt: new Date(Date.now() + 5 * day).toISOString() };
    setState(m, "stopped");
    return;
  }
  m.view = {
    ...m.view,
    phase: phase === "out_of_time" ? "paused" : phase,
    pausedFor: phase === "out_of_time" ? "no_credit" : phase === "paused" ? "idle" : null,
    perHourCents: phase === "awake" ? perHour(m.view.size) : null,
    deletesAt: null,
    deletedAt: phase === "deleted" ? new Date().toISOString() : null,
    deletedFor: phase === "deleted" ? "lapsed" : null,
    // Time awake so far, made up so the menu has something to count on from.
    seconds: Math.max(m.view.seconds, 7800),
    cents: m.view.host === "boat" ? 0 : Math.max(m.view.cents, 43.3),
  };
  if (m.view.host === "boat") m.view.perHourCents = null;
  setState(m, phase === "awake" ? "running" : "stopped");
}

/// What the Mac's server answers itself here, in place of the site.
async function onLocal(cmd: string, a: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "cloud_info":
      return cloud;
    case "cloud_state":
      if (!cloud.on) return { signedIn: false, sizes: [], defaultSize: null, lastSize: null, orgs: [], repo: null };
      return cloudState(String(a.repo ?? ""));
    case "place_cloud_task":
      return place(a);
    case "wake_cloud_machine": {
      const m = machines.find((x) => x.sandbox === a.id);
      if (!m) throw "Wain Cloud no longer has that machine.";
      await resume(m);
      return { phase: "awake" };
    }
    case "cloud_github_connect":
      return { url: "https://github.com/apps/wain-cloud/installations/new" };
    case "cloud_repo_projects":
      if (!query.has("base")) return local.call(cmd, a);
      return {
        repo: a.repo,
        orgs: cloudState(String(a.repo)).orgs.map((o) => ({ id: o.id, name: o.name, project: { id: `p_${o.id}`, state: "ready", hasBase: true } })),
      };
    case "cloud_boat":
    case "cloud_boat_test":
      return boatNow();
    case "cloud_boat_key":
      if (!/^boat_/.test(String(a.key ?? ""))) throw "Boat refused the key. Check it and try again.";
      boat = { ...boat, boat: boatAccount() };
      for (const m of listed()) if (m.view?.host === "boat") setUnreachable(m, false);
      return boatNow();
    case "cloud_boat_connect":
      return { url: "http://localhost:3000/api/cloud/boat/start" };
    case "cloud_boat_remove":
      for (const m of listed()) if (m.view?.host === "boat") setUnreachable(m, true);
      boat = { ...boat, boat: null };
      changed.emit();
      return { boat: null };
    default:
      return local.call(cmd, a);
  }
}

mockConvertFileSrc("macos");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    const byId = (id: unknown) => machines.find((m) => m.info.id === id);
    switch (cmd) {
      case "list_servers":
        return listed().map((m) => m.info);
      case "local_server":
        return null;
      case "cloud_info":
        return cloud;
      case "drop_cloud_machine": {
        const m = byId(a.id);
        if (m) {
          m.listed = false;
          m.view = null;
          setState(m, "stopped");
        }
        return null;
      }
      case "save_cloud_transcript":
        kept.set(`${a.server}/${a.sessionId}`, a.snapshot);
        return null;
      case "cloud_transcript":
        return kept.get(`${a.server}/${a.sessionId}`) ?? null;
      case "resume_boat": {
        const m = byId(a.id);
        if (!m) throw "This server is not a boat sandbox.";
        return resume(m);
      }
      case "reconnect_servers":
        for (const m of machines) m.conn.reconnect();
        return null;
      case "server_invoke": {
        if (a.server === "local") return onLocal(String(a.cmd), (a.args ?? {}) as Record<string, unknown>);
        const m = byId(a.server);
        if (!m) throw `no server named ${a.server}`;
        // Every machine here is this computer, so its own disk says nothing
        // about a Cloud machine's: the panel's switch decides.
        if (a.cmd === "machine_idle") {
          const used = m.diskFull ? 199_400_000_000 : 61_000_000_000;
          return { idle: false, disk: { usedBytes: used, totalBytes: 200_000_000_000 } };
        }
        return m.conn.call(String(a.cmd), a.args);
      }
      default:
        return onLocal(cmd, a);
    }
  },
  { shouldMockEvents: true },
);

// After the mock, since a row announces itself as it is made.
const ports = (query.get("machines") ?? "7321,7322").split(",");
ports.forEach((port, i) => {
  const sandbox = `bx_demo${i + 1}`;
  const id = `cloud${i + 1}`;
  const m: Machine = {
    sandbox,
    state: "stopped",
    listed: false,
    wanted: true,
    view: null,
    diskFull: false,
    info: {
      id,
      name: `cloud-demo${i + 1}`,
      named: true,
      url: `ws://127.0.0.1:${port}`,
      ssh: null,
      on: true,
      status: "disconnected",
      stage: null,
      error: null,
      fix: null,
      release: null,
      beta: false,
      latest: null,
      app: false,
      transcription: false,
      restarting: false,
      boat: { phase: "running", stopsAt: null, warning: false, note: null },
      cloud: true,
      via: null,
      liveBrowser: false,
      botSpaces: false, botTemplates: false, alerts: false, kind: "cloud", cloudBot: false, cloudMachine: null, cloudListedAt: null,
    },
    conn: connect(
      `ws://127.0.0.1:${port}`,
      token,
      (event, payload) => void emit("server_event", { server: id, event, payload }),
      (status, error) => {
        m.info = { ...m.info, status, error: m.state === "stopped" ? "Stopped" : (error ?? null) };
        announce();
      },
    ),
  };
  machines.push(m);
  setState(m, "stopped");
});

/// The control plane, by hand. Drawn over the app's corner.
function ControlPlane() {
  useSyncExternalStore(
    changed.subscribe,
    () =>
      `${failNext}${machines.map((m) => `${m.listed}${m.state}${m.info.status}${m.view?.phase}${m.diskFull}${!!m.view?.unreachable}`).join()}`,
  );
  const phases: [Phase | "deletes_soon", string][] = [
    ["awake", "Awake"],
    ["paused", "Paused"],
    ["out_of_time", "Out of time"],
    ["saved", "Saved"],
    ["deletes_soon", "Deletes soon"],
    ["deleted", "Deleted"],
  ];
  return (
    <div className="fixed right-3 bottom-3 z-[1000] flex flex-col gap-1.5 rounded-xl border border-border bg-popover p-3 text-ui shadow-lg">
      <span className="font-medium">Faked control plane</span>
      {listed().map((m) => (
        <div key={m.sandbox} className="flex flex-col gap-1">
          <span className="text-muted-foreground">
            {m.info.name} · {m.view?.phase ?? "none"} · {m.info.status}
          </span>
          <div className="flex flex-wrap gap-1">
            {phases.map(([phase, label]) => (
              <button key={phase} className="rounded border border-border px-1" onClick={() => setPhase(m, phase)}>
                {label}
              </button>
            ))}
            {m.view?.host === "boat" && (
              <label className="flex items-center gap-1">
                <input type="checkbox" checked={!!m.view.unreachable} onChange={(e) => setUnreachable(m, e.target.checked)} />
                Can't reach
              </label>
            )}
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={m.diskFull}
                onChange={(e) => ((m.diskFull = e.target.checked), changed.emit())}
              />
              Disk full
            </label>
          </div>
        </div>
      ))}
      <span className="text-muted-foreground">{machines.filter((m) => !m.listed).length} spare</span>
      <label className="flex items-center gap-1.5">
        Fail the next start
        <select value={failNext ?? ""} onChange={(e) => ((failNext = e.target.value || null), changed.emit())}>
          <option value="">no</option>
          <option value="busy">Cloud is busy</option>
          <option value="cap">At the awake cap</option>
        </select>
      </label>
    </div>
  );
}

// After the mock: the app's modules reach for Tauri as they load.
const { default: App } = await import("@/App");
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
    <ControlPlane />
  </React.StrictMode>,
);
