import { emit } from "@tauri-apps/api/event";
import { mockIPC } from "@tauri-apps/api/mocks";
import React, { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";

import PairPhoneDialog from "@/components/PairPhoneDialog";
import PhoneAppCard from "@/components/PhoneAppCard";
import ServersSettings from "@/components/settings/ServersSettings";
import { Button } from "@/components/ui/button";
import { TooltipProvider } from "@/components/ui/tooltip";
import DemoThemeBar from "@/demo/ThemeBar";
import "../App.css";

/// Every place the iPhone app's App Store link shows (#157), the real
/// components with Rust stubbed: Settings → Servers, whose Connect a device
/// opens Pair a phone, and the one-time card in the corner, which opens it too.
/// `?remote=off` is a Mac with no public address yet, whose Turn on remote
/// access starts one the way a first start does and opens Pair a phone over
/// it. The log under the page is every link the page asked to open.

// A relay address as the server reports one: a 16-character id under the relay.
const ADDRESS = "https://k3j9q2m8x7v4b6n1.relay.wainhq.com";
const startsOn = new URLSearchParams(location.search).get("remote") !== "off";
let remote = { on: startsOn, address: startsOn ? ADDRESS : null, error: null };
let switches = 0;

/// The server's side of a switch: on at once, the address a moment later.
function setRemote(on: boolean) {
  const at = ++switches;
  const announce = (next: typeof remote) => {
    remote = next;
    void emit("remote_access_changed", remote);
  };
  announce({ on, address: null, error: null });
  if (on) setTimeout(() => at === switches && announce({ ...remote, address: ADDRESS }), 3000);
  return remote;
}
const listeners = new Set<(line: string) => void>();
const log = (line: string) => listeners.forEach((l) => l(line));

/// A made-up pairing code: the shape of one, holding nothing. Sized and framed
/// as the server's own (`qrcode`'s SVG at 176px or more, with a quiet zone),
/// since the image's own size is part of how the dialog lays it out.
function fakePairingQr(): string {
  const n = 25;
  let seed = 7;
  const dark = (x: number, y: number) => {
    const finder = (fx: number, fy: number) => {
      const dx = x - fx;
      const dy = y - fy;
      if (dx < 0 || dy < 0 || dx > 6 || dy > 6) return null;
      return dx === 0 || dy === 0 || dx === 6 || dy === 6 || (dx > 1 && dx < 5 && dy > 1 && dy < 5);
    };
    const f = finder(0, 0) ?? finder(n - 7, 0) ?? finder(0, n - 7);
    if (f !== null) return f;
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % 3 === 0;
  };
  let d = "";
  const m = 6;
  const w = (n + 8) * m;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (dark(x, y)) d += `M${(x + 4) * m} ${(y + 4) * m}h${m}v${m}h-${m}z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${w}" height="${w}" viewBox="0 0 ${w} ${w}" shape-rendering="crispEdges"><rect x="0" y="0" width="${w}" height="${w}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

mockIPC(async (cmd, args) => {
  const call =
    cmd === "server_invoke"
      ? (args as { server: string; cmd: string; args: Record<string, unknown> })
      : { server: "local", cmd, args: args as Record<string, unknown> };
  switch (call.cmd) {
    case "list_servers":
    case "mcp_assistants":
      return [];
    case "get_remote_access":
      return remote;
    case "set_remote_access":
      return setRemote(Boolean(call.args.on));
    case "remote_access_qr":
      return fakePairingQr();
    case "plugin:opener|open_url":
      log(`open ${String(call.args.url)}`);
      return null;
    default:
      return null;
  }
}, { shouldMockEvents: true });

function Demo() {
  const [lines, setLines] = useState<string[]>([]);
  const [card, setCard] = useState(true);
  const [pairing, setPairing] = useState(false);
  useEffect(() => {
    const add = (line: string) => setLines((l) => [...l, line]);
    listeners.add(add);
    return () => void listeners.delete(add);
  }, []);
  return (
    <TooltipProvider>
      {/* The bar is fixed to the bottom-left, the card's own corner; a
          transformed box is what a fixed child lays out in instead. */}
      <div className="fixed top-0 right-0 z-50 h-56 w-60" style={{ transform: "translateZ(0)" }}>
        <DemoThemeBar />
      </div>
      <main className="mx-auto flex max-w-160 flex-col gap-7 px-8 pt-10 pb-48">
        <header className="flex flex-col gap-1">
          <h1 className="text-base font-medium">Servers</h1>
          <p className="text-ui text-muted-foreground">
            Ask your bot or any session to set one up for you. No need to add each by hand.
          </p>
        </header>
        <ServersSettings />
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={card} onClick={() => setCard(true)}>
            Show the card again
          </Button>
          <pre data-testid="log" className="text-xs text-muted-foreground">
            {lines.join("\n") || "no links opened yet"}
          </pre>
        </div>
      </main>
      {card && (
        <PhoneAppCard
          onDismiss={() => setCard(false)}
          onPair={() => {
            setCard(false);
            setPairing(true);
          }}
        />
      )}
      {pairing && <PairPhoneDialog server="local" label="this Mac" onClose={() => setPairing(false)} />}
    </TooltipProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Demo />
  </React.StrictMode>,
);
