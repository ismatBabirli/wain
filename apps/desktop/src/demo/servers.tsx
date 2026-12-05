// The whole app against two real `wain-serve`s, in a plain browser: one stands
// in for the in-process core, the other is a remote server. Tauri's IPC is
// mocked, and the mock does in the page what `servers.rs` does in Rust — so
// everything above the transport is the shipping code, talking to real agents.
//
//   WAIN_HOME=/tmp/l wain-serve --port 7320 &       # "Local Server"
//   WAIN_HOME=/tmp/r wain-serve --port 7418 &       # a remote one
//   open "/demo/servers.html?local=$(cat /tmp/l/serve-token)&remote=$(cat /tmp/r/serve-token)"
//
// `&localUrl=` and `&remoteUrl=` move them; put a TCP proxy in front of the
// remote and kill it to watch the app lose and regain a server mid-turn.

import type { Channel } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";
import "streamdown/styles.css";

import { answerPane, answerStep } from "@/demo/fakeCef";
import { connect } from "@/demo/serveSocket";
import type { ServerInfo } from "@/types/events";

const query = new URLSearchParams(location.search);

const local = connect(
  query.get("localUrl") ?? "ws://127.0.0.1:7320",
  query.get("local") ?? "",
  (event, payload) => void emit(event, payload),
  () => {},
  undefined,
  // The local stand-in hands its sessions' `wain browser` steps to this page's
  // browser, as the Mac's server hands them to the app's CEF.
  (cmd, args) => {
    if (cmd === "request" && (args as { cmd?: string }).cmd === "browser") return answerStep(args as never);
    if (cmd === "open_tab") return answerPane("browser_open", { ...(args as object), newTab: true }).value;
    throw `the demo answers no ${cmd}`;
  },
);

type Remote = { info: ServerInfo; conn: ReturnType<typeof connect> };
const remotes: Remote[] = [];
const announce = () => void emit("servers_changed", remotes.map((r) => r.info));

function addRemote(url: string, token: string, name: string, id = crypto.randomUUID().slice(0, 8)): ServerInfo {
  const info: ServerInfo = { id, name, named: true, url, ssh: null, on: true, status: "connecting", stage: null, error: null, fix: null, release: null, beta: false, latest: null, app: false, transcription: false, restarting: false, boat: null, cloud: false, via: null, liveBrowser: false, botGroups: false, botTemplates: false, alerts: false, kind: "server", cloudBot: false, cloudMachine: null, cloudListedAt: null };
  const remote: Remote = {
    info,
    conn: connect(
      url,
      token,
      (event, payload) => void emit("server_event", { server: id, event, payload }),
      (status, error, welcome) => {
        remote.info = { ...remote.info, status, error: error ?? null };
        // As `servers.rs` reads it: a Mac older than `transcription` says only `dictation`.
        if (welcome) remote.info.transcription = !!(welcome.transcription || welcome.dictation);
        if (welcome) {
          remote.info.liveBrowser = welcome.liveBrowser != null;
          remote.info.botGroups = welcome.botGroups != null;
          remote.info.botTemplates = welcome.botTemplates != null;
          remote.info.alerts = welcome.alerts != null;
        }
        announce();
      },
      // As `servers.rs` hands a server browser's frame on: its server's id first.
      (data) => {
        const idBytes = new TextEncoder().encode(id);
        const out = new Uint8Array(2 + idBytes.length + data.byteLength);
        new DataView(out.buffer).setUint16(0, idBytes.length);
        out.set(idBytes, 2);
        out.set(new Uint8Array(data), 2 + idBytes.length);
        frames?.onmessage(out.buffer);
      },
    ),
  };
  remotes.push(remote);
  return info;
}

if (query.get("remote")) {
  addRemote(query.get("remoteUrl") ?? "ws://127.0.0.1:7319", query.get("remote")!, query.get("remoteName") ?? "vps", "vps1");
}

let transcribeOn: string | null = null;
/// The window's frame channel, `server_browser_frames`'s argument.
let frames: Channel<ArrayBuffer> | null = null;

mockConvertFileSrc("macos");
mockIPC(
  async (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case "list_servers":
        return remotes.map((r) => r.info);
      case "add_server": {
        const url = String(a.url).replace(/^(?!ws:\/\/)/, "ws://");
        return addRemote(url, String(a.token), (a.name as string) ?? new URL(url).hostname);
      }
      case "remove_server":
        remotes.splice(remotes.findIndex((r) => r.info.id === a.id), 1);
        announce();
        return null;
      case "rename_server": {
        const remote = remotes.find((r) => r.info.id === a.id)!;
        const name = String(a.name).trim();
        remote.info = { ...remote.info, name: name || new URL(remote.info.url).hostname, named: !!name };
        announce();
        return null;
      }
      case "set_server_on": {
        const remote = remotes.find((r) => r.info.id === a.id)!;
        remote.info = { ...remote.info, on: !!a.on };
        remote.conn.setOn(!!a.on);
        announce();
        return null;
      }
      // SSH needs the Mac's own `ssh`, which a browser page cannot run.
      case "add_ssh_server":
        throw { message: "SSH is not available in the browser demo. Use an address and token.", fix: null };
      case "trust_host_key":
      case "run_server_login":
      case "run_gh_login":
        throw "SSH is not available in the browser demo.";
      case "reconnect_servers":
        for (const r of remotes) r.conn.reconnect();
        return null;
      // Updates are faked here: a real `update_server` would run `wain update`
      // beside the demo's own servers. A check always finds a release.
      case "set_server_beta":
      case "check_server_update":
      case "ignore_server_update":
      case "update_server":
      case "restart_server_now": {
        const remote = remotes.find((r) => r.info.id === (a.id ?? a.server))!;
        const latest = remote.info.beta ? "0.12.0-beta.1" : "0.11.0";
        const next: Partial<ServerInfo> = {
          set_server_beta: { beta: !!a.beta },
          check_server_update: { latest },
          ignore_server_update: { latest: null },
          update_server: { latest: null, restarting: true },
          restart_server_now: { restarting: false },
        }[cmd];
        remote.info = { ...remote.info, ...next };
        announce();
        return cmd === "check_server_update" ? latest : cmd === "update_server" ? "restarting" : null;
      }
      // "Transcribe on" is the app's own setting, which a `wain-serve` standing
      // in for the core does not keep, so the page keeps it.
      case "set_transcribe_on":
        transcribeOn = (a.server as string | null) ?? null;
        return null;
      case "transcription_status":
        return { ...((await local.call(cmd, a)) as object), transcribeOn };
      case "server_browser_frames":
        frames = a.channel as Channel<ArrayBuffer>;
        return null;
      case "server_frame_ack":
        remotes.find((r) => r.info.id === a.server)?.conn.send({ ack: a.seq });
        return null;
      case "servers_behind":
        return remotes.filter((r) => r.info.latest && (r.info.beta || !a.beta)).map((r) => r.info.id);
      case "server_invoke": {
        if (a.server === "local") return local.call(String(a.cmd), a.args);
        const remote = remotes.find((r) => r.info.id === a.server);
        if (!remote) throw `no server named ${a.server}`;
        return remote.conn.call(String(a.cmd), a.args);
      }
      default: {
        const pane = answerPane(cmd, a);
        if (pane.answered) return pane.value;
        return local.call(cmd, a);
      }
    }
  },
  { shouldMockEvents: true },
);

// After the mock: the app's modules reach for Tauri as they load.
const { default: App } = await import("@/App");
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
