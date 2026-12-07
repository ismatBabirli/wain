import { Check, Copy, Globe } from "lucide-react";
import { useEffect, useState } from "react";

import AppStoreQr from "@/components/AppStoreQr";
import CommandChip from "@/components/settings/CommandChip";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Spinner from "@/components/ui/spinner";
import { useCopied } from "@/hooks/useCopied";
import { openAppStore } from "@/lib/appStore";
import { needLine } from "@/lib/tailscale";
import { invoke, listen } from "@/lib/transport";
import type { RemoteAccess } from "@/types/events";

/// The phone's way in to one server (#23): a QR of that server's public
/// address, token and name, which the server itself draws. It carries the
/// token, so it is fetched while this is mounted and gone with it. A server
/// with no public address gets the switch for one, and never a Turn off: a
/// restart drops every client, and an app reaching it by that address could
/// not get back in.
export default function PairPhoneDialog({
  server,
  name,
  label,
  onClose,
}: {
  server: string;
  /// What the phone will call the server. None lets the server name itself.
  name?: string;
  /// How this copy names the server.
  label: string;
  onClose: () => void;
}) {
  const [remote, setRemote] = useState<RemoteAccess | null>(null);
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  const [turningOn, setTurningOn] = useState(false);
  const [copied, copy] = useCopied<"address" | "token">();

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    void listen<RemoteAccess>("remote_access_changed", ({ payload, server: from }) => {
      if (from === server) setRemote(payload);
    }).then((off) => {
      if (!live) return off();
      unlisten = off;
      void invoke<RemoteAccess>("get_remote_access", {}, server)
        .then((now) => live && setRemote(now))
        .catch((e) => {
          if (!live) return;
          // A server from before #23 answers this on a Mac alone.
          if (String(e).includes("unknown command")) setOld(true);
          else setError(String(e));
        });
    });
    return () => {
      live = false;
      unlisten?.();
    };
  }, [server]);

  const address = remote?.on ? remote.address : null;
  useEffect(() => {
    if (!address) return;
    let live = true;
    setSvg(null);
    setError(null);
    void invoke<string>("remote_access_qr", { name }, server)
      .then((qr) => live && setSvg(qr))
      .catch((e) => live && setError(String(e)));
    return () => {
      live = false;
    };
  }, [server, name, address]);

  const turnOn = () => {
    setTurningOn(true);
    void invoke<RemoteAccess>("set_remote_access", { on: true }, server)
      .then(setRemote)
      .catch((e) => setError(String(e)))
      .finally(() => setTurningOn(false));
  };

  const off = remote && !remote.on;
  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-80 overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Pair a phone</DialogTitle>
          <DialogDescription>
            {old
              ? `${label} runs a Wain from before pairing from here. Update it from its ⋯ menu, or run this on it:`
              : off
                ? `A phone reaches ${label} through a public address, and it has none yet. The phone still needs the code to get in, and the relay can't read your traffic.`
                : `Point the iPhone's Camera at this, or scan it from Wain's Add server. Anyone holding it can use ${label}.`}
          </DialogDescription>
        </DialogHeader>
        {old ? (
          <CommandChip command="wain server pair" />
        ) : off ? (
          <div className="flex flex-col items-end gap-2">
            {error && <p className="self-stretch text-ui text-destructive">{error}</p>}
            <Button size="sm" disabled={turningOn} onClick={turnOn}>
              {turningOn ? <Spinner className="size-3.5" /> : <Globe />}
              Turn on public address
            </Button>
          </div>
        ) : (
          // White under the code whatever the theme: a scanner reads dark on light.
          <div className="flex aspect-square flex-col items-center justify-center gap-2.5 rounded-lg border border-hairline bg-white p-3">
            {svg ? (
              <img alt="Pairing QR code" className="w-full" src={`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`} />
            ) : error || (remote?.on && !address && remote.error) ? (
              <p className="px-3 text-center text-ui text-black/60">{error ?? remote?.error}</p>
            ) : (
              <>
                <Spinner className="size-4 text-black/40" />
                {remote?.on && !address && (
                  <p className="px-3 text-center text-ui text-black/60">
                    {remote.tailscale
                      ? remote.need
                        ? `${needLine(remote.need)}.`
                        : "Starting its Tailscale address."
                      : "Starting its public address. The first time takes about 30 seconds."}
                  </p>
                )}
              </>
            )}
          </div>
        )}
        {address && (
          // Both halves of another Mac's Add server form. The token is
          // fetched on Copy alone and never held here.
          <div className="flex flex-col gap-1.5">
            <p className="text-ui text-muted-foreground">Another computer adds it in Add server with this address and token.</p>
            <div className="flex h-8 w-full min-w-0 items-center rounded-md border border-border dark:border-input">
              <code className="flex-1 truncate pl-3 font-mono text-code text-foreground">{address}</code>
              <CopyIcon label="Copy address" done={copied === "address"} onClick={() => void copy(address, "address")} />
              <span aria-hidden className="h-full w-px bg-border dark:bg-input" />
              <code className="w-20 shrink-0 truncate pl-3 font-mono text-code text-muted-foreground">••••••</code>
              <CopyIcon
                label="Copy token"
                done={copied === "token"}
                onClick={() =>
                  void invoke<string>("remote_access_token", {}, server)
                    .then((token) => copy(token, "token"))
                    .catch(console.error)
                }
              />
            </div>
          </div>
        )}
        <AppStoreLine />
      </DialogContent>
    </Dialog>
  );
}

/// The way to the app itself, for a reader with nothing on the phone yet to
/// scan the pairing code with. Smaller than that code and under it, so the
/// pairing code is still the one a camera finds first.
function AppStoreLine() {
  return (
    <div className="flex items-center gap-3 border-t border-border pt-4">
      <AppStoreQr size={72} className="rounded-md ring-1 ring-border" />
      <p className="text-ui text-muted-foreground">
        <span className="block font-medium text-foreground">No Wain on your phone yet?</span>
        Scan to get it from the{" "}
        <button type="button" className="text-foreground underline underline-offset-2" onClick={openAppStore}>
          App&nbsp;Store
        </button>
        .
      </p>
    </div>
  );
}

function CopyIcon({ label, done, onClick }: { label: string; done: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="mx-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
  );
}
