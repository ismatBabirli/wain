import { mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";

import CloudPaused from "@/components/chat/CloudPaused";
import MachineSelector from "@/components/composer/MachineSelector";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import type { Project, ServerInfo } from "@/types/events";
import "../App.css";

/// Wain Cloud's billing marks outside Settings (#255), on the real components
/// with Rust answered in the page: the machine picker's "80% used" on Chatale
/// AI's Cloud row, and a Cloud task's line once its machine paused at $0, with
/// Add credit and Change plan for a manager. `?member` is a reader who doesn't
/// manage Plorigo, so the line has no buttons; `?out` greys Cloud at $0.

const query = new URLSearchParams(location.search);
const member = query.has("member");
const SITE = "https://www.wainhq.com";

const info = (id: string, name: string, extra: Partial<ServerInfo> = {}): ServerInfo => ({
  id,
  name,
  named: true,
  url: "",
  ssh: null,
  on: true,
  status: "connected",
  stage: null,
  error: null,
  fix: null,
  release: "0.24.0",
  beta: false,
  latest: null,
  app: false,
  transcription: true,
  restarting: false,
  boat: null,
  cloud: false,
  cloudBot: false,
  via: null,
  liveBrowser: false,
  botGroups: true,
  botTemplates: true,
  alerts: true,
  kind: "linux",
  cloudMachine: null,
  cloudListedAt: null,
  ...extra,
});

const MACHINE = info("cloud-1", "Fix the login redirect loop", {
  cloud: true,
  cloudMachine: {
    id: "m1",
    repo: "plorigo/wain",
    size: "4cpu-8gb",
    state: "stopped",
    phase: "paused",
    pausedFor: "no_credit",
    host: "cloud",
    seconds: 3600,
    cents: 10,
    perHourCents: null,
    org: { id: "org_plorigo", name: "Plorigo" },
    deletesAt: null,
    deletedAt: null,
    deletedFor: null,
    bot: null,
    unreachable: null,
  },
});

const org = (id: string, slug: string, name: string, extra = {}) => ({
  id,
  slug,
  name,
  plan: { id: "free", name: "Free" },
  trial: { open: false, on: true },
  leftCents: 90,
  awake: 0,
  awakeCap: 10,
  largest: "4cpu-8gb",
  manage: true,
  low: true,
  blocked: { "8cpu-16gb": "Plus and up" },
  refused: null,
  ...extra,
});

mockIPC(async (raw, args) => {
  // This Mac's server is reached through `server_invoke`, as on a Mac.
  const cmd = raw === "server_invoke" ? String((args as { cmd: string }).cmd) : raw;
  switch (cmd) {
    case "cloud_info":
      return { on: true, error: null };
    case "local_server":
      return info("local", "Ismat's MacBook Pro", { kind: "mac", app: true });
    case "list_servers":
      return [MACHINE, info("dev", "Dev server")];
    case "cloud_orgs":
      return {
        signedIn: true,
        open: true,
        orgs: [{ id: "org_plorigo", name: "Plorigo", slug: "plorigo", manage: !member }],
        siteUrl: SITE,
        createOrgUrl: `${SITE}/app/new`,
        linkGithubUrl: `${SITE}/app/link-github`,
      };
    case "cloud_state":
      return {
        signedIn: true,
        site: SITE,
        sizes: [
          { id: "4cpu-8gb", name: "4 vCPU · 8 GB", vcpu: 4, memoryGb: 8, perHourCents: 10 },
          { id: "8cpu-16gb", name: "8 vCPU · 16 GB", vcpu: 8, memoryGb: 16, perHourCents: 20 },
        ],
        defaultSize: "4cpu-8gb",
        lastSize: null,
        orgs: query.has("out")
          ? [org("org_plorigo", "plorigo", "Plorigo", { plan: { id: "plus", name: "Plus" }, trial: { open: false, on: false }, leftCents: 0, low: false, refused: { code: "out_of_time", message: "Plorigo is out of Cloud time." } })]
          : [org("org_chatale", "chatale-ai", "Chatale AI")],
        repo: { slug: "chatale-ai/app", owner: "chatale-ai", orgIds: [query.has("out") ? "org_plorigo" : "org_chatale"], refused: null, payer: null },
      };
    case "plugin:opener|open_url":
      document.title = `Opened ${SITE}`;
      return null;
    default:
      return null;
  }
});

const PROJECTS: Project[] = [
  { path: "/Users/ismat/projects/app", name: "app", space: null, remote: "github.com/chatale-ai/app", lastSelected: "" },
  { path: "wain://dev/home/ismat/app", name: "app", space: null, remote: "github.com/chatale-ai/app", lastSelected: "" },
];

function Demo() {
  return (
    <div className="grid min-h-screen grid-cols-2 content-start gap-10 bg-sheet p-8 text-foreground">
      <DemoThemeBar />
      <section className="flex flex-col gap-3">
        <h2 className="text-ui font-semibold">Machine picker</h2>
        <div className="flex h-64 items-end">
          <MachineSelector projects={PROJECTS} value={PROJECTS[0].path} onSelect={() => {}} />
        </div>
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="text-ui font-semibold">A Cloud task paused at $0</h2>
        <p className="text-tool">Fixed: the callback kept the old return URL. PR #231 is open and its checks are running.</p>
        <CloudPaused server="cloud-1" />
      </section>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <TooltipProvider>
      <Demo />
    </TooltipProvider>
  </React.StrictMode>,
);
