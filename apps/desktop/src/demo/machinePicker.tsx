// The whole app on its new-task page, for the machine picker listing every
// paired server (#340): This Mac holds the project, Worker is paired and up but
// holds no checkout of it, and Build box is paired and offline. Cloud is open
// to the repo's org, so its row leads. Picking Worker opens Attach project
// there with the repo picked; Attach "clones" it and the composer moves onto
// Worker's new checkout. Tauri's IPC is mocked; anything not named below
// rejects the way `invoke` does outside Tauri. Reload to start again.

import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import type { AgentAvailability, GithubRepo, Harness, Model, Project, ServerInfo } from "@/types/events";

const SITE = "https://www.wainhq.com";
const REMOTE = "github.com/ismatbabirli/wain";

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
  transcription: false,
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

const SERVERS: ServerInfo[] = [
  info("worker", "Worker"),
  info("build", "Build box", { status: "disconnected", error: "connection refused" }),
];

const project = (path: string): Project => ({ path, name: "wain", space: null, remote: REMOTE, lastSelected: "2026-12-06T00:00:00Z" });
/// Each machine's attached projects. Worker has none until the clone lands.
const projects: Record<string, Project[]> = { local: [project("/Users/ismat/projects/wain")], worker: [] };

const REPOS: GithubRepo[] = [
  { slug: "ismatBabirli/wain", description: "Run coding agents in parallel", path: null },
  { slug: "ismatBabirli/infra", description: "Servers and deploy scripts", path: null },
];

const AGENTS: [Harness, string][] = [["claude_code", "Claude Code"]];

const MODELS: Model[] = [
  {
    id: "opus",
    label: "Opus 5.5",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    arg: "opus",
    provider: "anthropic",
    acceptsImages: true,
    secondary: false,
    supportsFast: true,
  },
];

const ORG = {
  id: "org_plorigo",
  slug: "plorigo",
  name: "Plorigo",
  plan: { id: "plus", name: "Plus" },
  trial: { open: false, on: false },
  leftCents: 3120,
  awake: 0,
  awakeCap: 10,
  largest: "8cpu-16gb",
  manage: true,
  low: false,
  blocked: {},
  refused: null,
};

function answer(cmd: string, server: string, args: Record<string, unknown>): unknown {
  switch (cmd) {
    case "local_server":
      return info("local", "Ismat's MacBook Pro", { kind: "mac", app: true });
    case "list_servers":
      return SERVERS;
    case "list_projects":
      return projects[server] ?? [];
    case "github_repos":
      return REPOS;
    case "clone_github_repo":
      // As `clone_github_repo` does: into `~/wain/<name>`, attached and picked.
      return new Promise((resolve) =>
        setTimeout(() => {
          const name = String(args.slug).split("/").pop()!;
          projects[server] = [...(projects[server] ?? []), project(`/home/dev/wain/${name}`)];
          resolve(projects[server]);
        }, 1200),
      );
    case "cloud_info":
      return { on: true, error: null };
    case "cloud_orgs":
      return {
        signedIn: true,
        open: true,
        orgs: [{ id: ORG.id, name: ORG.name, slug: ORG.slug, manage: true }],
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
        orgs: [ORG],
        repo: { slug: "ismatbabirli/wain", owner: "ismatbabirli", orgIds: [ORG.id], refused: null, payer: null },
      };
    case "check_agent_updates":
      return [];
    case "agent_availability":
      return AGENTS.map(
        ([harness, label]): AgentAvailability => ({
          harness,
          label,
          available: true,
          reason: "",
          installCommand: null,
          docsUrl: null,
          loginCommand: "",
          loginHint: null,
        }),
      );
    case "list_models":
      return MODELS;
    case "list_branches":
      return { current: "main", branches: ["main"], defaultBase: "origin/main", dirty: 0 };
    case "list_session_index_items":
    case "list_drafts":
    case "list_slash_commands":
    case "server_caches":
      return cmd === "server_caches" ? {} : [];
    case "set_app_selection":
    case "reconnect_servers":
    case "warm_file_index":
    case "set_last_selected_project":
      return null;
    default:
      console.info("[demo] nothing stubbed for", cmd, server);
      throw `demo: nothing stubbed for ${cmd}`;
  }
}

mockConvertFileSrc("macos");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as { cmd?: string; server?: string; args?: Record<string, unknown> };
    return cmd === "server_invoke"
      ? answer(a.cmd!, a.server ?? "local", a.args ?? {})
      : answer(cmd, "local", (args ?? {}) as Record<string, unknown>);
  },
  { shouldMockEvents: true },
);

// The picker as a Mac draws it, "This Mac", from whichever browser opens this.
Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });

// After the mock: the app's modules reach for Tauri as they load.
const { default: App } = await import("@/App");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
