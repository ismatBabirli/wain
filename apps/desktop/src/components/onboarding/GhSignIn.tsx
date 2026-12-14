import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Spinner from "@/components/ui/spinner";
import { invoke, LOCAL } from "@/lib/transport";
import { cn } from "@/lib/utils";

export type GhPhase = "waiting" | "code" | "failure";

/// The `gh` sign-in dialog's three states, drawn off the flow that drives
/// them so the demo can mount each one. Paper file "Wain — Design System" ›
/// Desktop p-2-0 › "GitHub sign-in dialog" (a6FM9): the code with Copy beside
/// it, Open GitHub in the footer.
export function GhSignInDialog({
  open,
  phase,
  code,
  error,
  layer,
  onCancel,
  onRetry,
  onOpen,
}: {
  open: boolean;
  phase: GhPhase;
  code: string;
  error: string | null;
  /// A z-index class for overlay and dialog both, raised over onboarding.
  layer?: string;
  onCancel: () => void;
  onRetry: () => void;
  onOpen: () => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [code, phase]);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <DialogContent showClose={false} dismissible={phase === "failure"} className={cn("sm:max-w-100", layer)} overlayClassName={layer}>
        <DialogHeader>
          <DialogTitle>{phase === "failure" ? "GitHub sign-in failed" : "Sign in to GitHub"}</DialogTitle>
        </DialogHeader>
        {phase === "waiting" && (
          <p className="flex items-center gap-2 text-ui text-muted-foreground">
            <Spinner className="size-3.5" />
            Getting a code from GitHub…
          </p>
        )}
        {phase === "code" && (
          <div className="flex flex-col gap-3">
            <p className="text-ui text-muted-foreground">Enter this code on GitHub.</p>
            <div className="flex items-center gap-2 rounded-md bg-foreground/5 px-3 py-2">
              <span aria-label="One-time code" className="flex-1 font-mono text-base tracking-[0.12em] select-all">
                {code}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={copied ? "Copied" : "Copy one-time code"}
                onClick={() => {
                  void navigator.clipboard.writeText(code);
                  setCopied(true);
                }}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <span aria-live="polite" className="sr-only">
              {copied ? "Code copied" : ""}
            </span>
            <p className="flex items-center gap-2 text-ui text-muted-foreground">
              <Spinner className="size-3.5" />
              Waiting for you to finish in your browser…
            </p>
          </div>
        )}
        {phase === "failure" && <p className="text-ui break-words">{error}</p>}
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          {phase === "code" && (
            <Button type="button" onClick={onOpen}>
              Open GitHub
            </Button>
          )}
          {phase === "failure" && (
            <Button type="button" onClick={onRetry}>
              Try again
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

type GhStart = { url: string; code: string };

/// Drives `gh`'s own login on this machine through the dialog: start it,
/// show its code, wait for the browser flow to land. Cancel stops the `gh`
/// process; a failure shows `gh`'s reason as it gave it.
export default function GhSignIn({
  open,
  onClose,
  onSignedIn,
}: {
  open: boolean;
  onClose: () => void;
  onSignedIn: () => void;
}) {
  const [phase, setPhase] = useState<GhPhase>("waiting");
  const [start, setStart] = useState<GhStart | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPhase("waiting");
    setStart(null);
    setError(null);
    void (async () => {
      try {
        const started = await invoke<GhStart>("gh_sign_in_start", {}, LOCAL);
        if (!live) return;
        setStart(started);
        setPhase("code");
        while (live) {
          if (await invoke<boolean>("gh_sign_in_wait", {}, LOCAL)) {
            if (live) onSignedIn();
            return;
          }
        }
      } catch (err) {
        if (live) {
          setError(String(err));
          setPhase("failure");
        }
      }
    })();
    return () => {
      live = false;
      // Leaving this state (closed, retried, or unmounted) stops `gh`.
      void invoke("gh_sign_in_cancel", {}, LOCAL).catch(() => {});
    };
  }, [open, attempt, onSignedIn]);

  const cancel = () => {
    void invoke("gh_sign_in_cancel", {}, LOCAL).catch(() => {});
    onClose();
  };

  return (
    <GhSignInDialog
      open={open}
      phase={phase}
      code={start?.code ?? ""}
      error={error}
      layer="z-[1020]"
      onCancel={cancel}
      onRetry={() => {
        void invoke("gh_sign_in_cancel", {}, LOCAL).catch(() => {});
        setAttempt((n) => n + 1);
      }}
      onOpen={() => {
        if (start) void openUrl(start.url);
      }}
    />
  );
}
