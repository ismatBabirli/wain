// A server's browser where Google refuses the sign-in (#209, #217): the real
// `ServerPage` against a server faked in the page. Take over lands on Google's
// refusal page a moment later, the way a drive does; Done leaves the tab there,
// so the line under the watching strip is what is being judged. × then Done
// must bring it back.

import type { Channel } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import React from "react";
import ReactDOM from "react-dom/client";

import type { ServerInfo } from "@/types/events";
import "../App.css";

const SESSION = "demo-google";
const SERVER = "worker";
const SIGN_IN = { url: "https://accounts.google.com/v3/signin/identifier", title: "Sign in - Google Accounts" };
const REFUSED = { url: "https://accounts.google.com/v3/signin/rejected", title: "Couldn't sign you in" };

const server = (id: string, name: string, app: boolean): ServerInfo => ({
  id, name, named: true, url: `ws://${id}.test`, ssh: null, on: true, status: "connected", stage: null, error: null,
  fix: null, release: null, beta: false, latest: null, app, transcription: false, restarting: false, boat: null,
  cloud: false, via: null, liveBrowser: true, botSpaces: false, botTemplates: false, alerts: false, kind: "linux", cloudBot: false, cloudMachine: null, cloudListedAt: null,
});
const SERVERS = [server(SERVER, "worker-ai", false), server("mac", "Studio-Mac", true)];

let page = { ...SIGN_IN, googleRefused: false };
let driver: { id: number; device: string; connected: boolean } | null = null;

function send() {
  const tab = { id: 1, ...page, loading: false, discarded: false, opener: null };
  void emit("server_event", {
    server: SERVER,
    event: "server_browser_tabs",
    payload: { sessionId: SESSION, tabs: [tab], agentTab: 1, driver },
  });
}

/// The page the frame shows: Google's refusal in words, or its sign-in.
async function still(width: number, height: number): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, width, height);
  g.fillStyle = "#1f1f1f";
  g.font = "28px system-ui";
  g.fillText(page.googleRefused ? "Couldn't sign you in" : "Sign in", 48, 96);
  g.font = "15px system-ui";
  g.fillStyle = "#444";
  g.fillText(page.googleRefused ? "This browser or app may not be secure." : "Use your Google Account", 48, 132);
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  return new Uint8Array(await blob.arrayBuffer());
}

let frames: Channel<ArrayBuffer> | null = null;
let seq = 0;
/// One frame down the window's channel, as `servers.rs` hands it over.
async function paint(maxWidth: number, maxHeight: number) {
  const width = Math.max(320, Math.round(maxWidth / (window.devicePixelRatio || 1)));
  const height = Math.max(240, Math.round(maxHeight / (window.devicePixelRatio || 1)));
  const jpeg = await still(width, height);
  const head = new TextEncoder().encode(
    JSON.stringify({ sessionId: SESSION, tab: 1, seq: ++seq, metadata: { deviceWidth: width, deviceHeight: height } }),
  );
  const id = new TextEncoder().encode(SERVER);
  const out = new Uint8Array(7 + id.length + head.length + jpeg.length);
  const view = new DataView(out.buffer);
  view.setUint16(0, id.length);
  out.set(id, 2);
  out[2 + id.length] = 0xfe;
  view.setUint32(3 + id.length, head.length);
  out.set(head, 7 + id.length);
  out.set(jpeg, 7 + id.length + head.length);
  frames?.onmessage(out.buffer);
}
let watching = { maxWidth: 0, maxHeight: 0 };

/// The server's side of the drive: a take forgets the refusal, then Google
/// refuses again; Done leaves the tab where it is.
function serve(cmd: string, a: Record<string, unknown>): unknown {
  switch (cmd) {
    case "server_browser_take":
      driver = { id: 9, device: String(a.device), connected: true };
      page = { ...SIGN_IN, googleRefused: false };
      send();
      setTimeout(() => {
        page = { ...REFUSED, googleRefused: true };
        send();
        void paint(watching.maxWidth, watching.maxHeight);
      }, 600);
      return { driver: 9 };
    case "server_browser_done":
      driver = null;
      send();
      return { kept: 0 };
    case "server_browser_watch":
      watching = { maxWidth: Number(a.maxWidth), maxHeight: Number(a.maxHeight) };
      void paint(watching.maxWidth, watching.maxHeight);
      return null;
    default:
      return null;
  }
}

mockIPC(
  (cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case "list_servers":
        return SERVERS;
      case "server_browser_frames":
        frames = a.channel as Channel<ArrayBuffer>;
        return null;
      case "server_invoke":
        return serve(String(a.cmd), (a.args ?? {}) as Record<string, unknown>);
      default:
        return null;
    }
  },
  { shouldMockEvents: true },
);

// After the mock: the app's modules reach for Tauri as they load.
const { default: ServerPage } = await import("@/components/browser/ServerPage");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { default: DemoThemeBar } = await import("@/demo/ThemeBar");
const { useServerBrowser } = await import("@/lib/serverBrowser");

function Demo() {
  const tab = useServerBrowser(SESSION)?.tabs[0];
  React.useEffect(() => {
    const id = setTimeout(send, 100);
    return () => clearTimeout(id);
  }, []);
  return (
    <TooltipProvider>
      <div className="flex min-h-screen flex-col gap-4 p-10">
        <h1 className="text-lg font-medium">Google refused a server's browser</h1>
        <p className="max-w-xl text-xs text-muted-foreground">
          The real pane. Take over: Google refuses a moment later. Press × on the line, then Done: the line comes
          back under the watching strip while Google still refuses.
        </p>
        <div className="flex h-[480px] w-[860px] flex-col overflow-hidden rounded-lg border border-border bg-card">
          {tab && <ServerPage sessionId={SESSION} tab={tab} active busy={false} />}
        </div>
      </div>
      <DemoThemeBar />
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
