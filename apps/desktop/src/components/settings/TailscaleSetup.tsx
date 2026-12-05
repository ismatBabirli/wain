import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, Copy, Info } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import CommandChip from "@/components/settings/CommandChip";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Spinner from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCopied } from "@/hooks/useCopied";
import { agentPrompt, GUIDE, needLine, TAILSCALE_DNS_PAGE, TAILSCALE_DOWNLOAD } from "@/lib/tailscale";
import { invoke, type ServerId } from "@/lib/transport";
import { cn } from "@/lib/utils";
import type { ServerKind, TailscaleNeed } from "@/types/events";

const open = (url: string) => () => void openUrl(url).catch(console.error);

/// What Tailscale still wants on a server before it can serve there: one line
/// and the button that does it where Wain can, else the guide and a prompt for
/// the reader's agent. The server looks again every few seconds, so there is
/// no Check again.
export default function TailscaleSetup({ need, server, machine }: { need: TailscaleNeed; server: ServerId; machine: ServerKind | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fix = () => {
    setBusy(true);
    setError(null);
    invoke<string | null>("remote_access_fix", {}, server)
      .then((page) => (page ? openUrl(page) : undefined))
      .catch((e) => setError(String(e)))
      .finally(() => setBusy(false));
  };
  const fixButton = (label: string, doing = label) => (
    <Button variant="outline" size="xs" disabled={busy} onClick={fix}>
      {busy && <Spinner className="size-3" />}
      {busy ? doing : label}
    </Button>
  );

  let action: ReactNode = null;
  let command: string | null = null;
  switch (need.kind) {
    case "install":
      action = need.fix ? fixButton("Install Tailscale", "Installing…") : (
        <Button variant="outline" size="xs" onClick={open(TAILSCALE_DOWNLOAD)}>
          Download
        </Button>
      );
      break;
    case "start":
      if (need.fix) action = fixButton("Start Tailscale");
      break;
    case "sign_in":
      action = need.url ? (
        <Button variant="outline" size="xs" onClick={open(need.url)}>
          Sign in
        </Button>
      ) : need.fix ? (
        fixButton("Sign in")
      ) : null;
      break;
    case "https":
      action = (
        <Button variant="outline" size="xs" onClick={open(need.url ?? TAILSCALE_DNS_PAGE)}>
          Turn on
        </Button>
      );
      break;
    case "taken":
      // Someone else's handler on 443: only its owner should take it down.
      command = "tailscale serve --https=443 off";
      break;
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className={cn("min-w-0 flex-1 basis-40", error && "text-destructive")}>{error ?? needLine(need)}</span>
        <span className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {action ??
            (!command && (
              <>
                <GuideButton machine={machine} />
                <CopyPromptButton machine={machine} />
              </>
            ))}
        </span>
      </div>
      {command && <CommandChip command={command} />}
    </div>
  );
}

/// Tailscale's setup as numbered steps, with each platform's download: the
/// server and every device that connects must share one tailnet. The prompt
/// is for a reader who would rather have their agent do it.
export function TailscaleGuideDialog({
  open: shown,
  onOpenChange,
  machine,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  machine: ServerKind | null;
}) {
  const [copied, copy] = useCopied();
  return (
    <Dialog open={shown} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-105 grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>Set up Tailscale</DialogTitle>
        </DialogHeader>
        <ol className="flex flex-col gap-3.5">
          {GUIDE.map((step, i) => (
            <li key={step.text} className="flex gap-2.5 text-ui">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-card text-[11px] font-semibold ring-1 ring-hairline">
                {i + 1}
              </span>
              <span className="flex min-w-0 flex-col gap-0.5 pt-px">
                {step.text}
                {step.links && (
                  <span className="text-muted-foreground">
                    {step.links.map((link, j) => (
                      <Fragment key={link.label}>
                        {j > 0 && " · "}
                        <button
                          type="button"
                          onClick={open(link.url)}
                          className="cursor-pointer text-foreground underline decoration-1 underline-offset-2 hover:decoration-2"
                        >
                          {link.label}
                        </button>
                      </Fragment>
                    ))}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ol>
        <div className="flex justify-end border-t border-hairline pt-4">
          <Button variant="outline" size="sm" onClick={() => void copy(agentPrompt(machine))}>
            {copied ? <Check /> : <Copy />}
            Copy agent prompt
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/// The guide where Tailscale has no button of its own to fix what it needs.
function GuideButton({ machine }: { machine: ServerKind | null }) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <Button variant="outline" size="xs" onClick={() => setShown(true)}>
        <Info />
        Tailscale guide
      </Button>
      <TailscaleGuideDialog open={shown} onOpenChange={setShown} machine={machine} />
    </>
  );
}

function CopyPromptButton({ machine }: { machine: ServerKind | null }) {
  const [copied, copy] = useCopied();
  return (
    <Button variant="outline" size="xs" onClick={() => void copy(agentPrompt(machine))}>
      {copied ? <Check /> : <Copy />}
      Copy agent prompt
    </Button>
  );
}

/// A small icon button with its name in a real tooltip, riding inside the
/// Tailscale choice.
function IconAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" aria-label={label} onClick={onClick} className="text-muted-foreground hover:text-foreground">
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/// The Tailscale choice when turning Remote on: one outlined control whose
/// body picks it, with the guide and the agent prompt riding inside, since
/// both are about setting up the way being picked. Three buttons side by
/// side, not nested: a button inside a button is not one a keyboard reaches.
export function TailscaleChoice({ icon, machine, onPick }: { icon: ReactNode; machine: ServerKind | null; onPick: () => void }) {
  const [shown, setShown] = useState(false);
  const [copied, copy] = useCopied();
  return (
    <span className="inline-flex h-7 items-center rounded-[min(var(--radius-md),12px)] border border-border bg-card pr-0.5 dark:border-input dark:bg-input/30">
      <Button variant="ghost" size="sm" className="h-full pl-2 hover:bg-transparent dark:hover:bg-transparent" onClick={onPick}>
        {icon}
        Tailscale
      </Button>
      <IconAction label="Tailscale guide" onClick={() => setShown(true)}>
        <Info />
      </IconAction>
      <IconAction label="Copy agent prompt" onClick={() => void copy(agentPrompt(machine))}>
        {copied ? <Check /> : <Copy />}
      </IconAction>
      <TailscaleGuideDialog open={shown} onOpenChange={setShown} machine={machine} />
    </span>
  );
}

/// The page's own way to the guide, whatever Remote is doing.
export function TailscaleGuideNote() {
  const [shown, setShown] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setShown(true)} className="cursor-pointer underline underline-offset-2 hover:text-foreground">
        Tailscale setup guide
      </button>
      <TailscaleGuideDialog open={shown} onOpenChange={setShown} machine={null} />
    </>
  );
}
