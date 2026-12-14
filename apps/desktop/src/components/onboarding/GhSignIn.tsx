import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Button } from "@/components/ui/button";
import { Input, inputClassName } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import Spinner from "@/components/ui/spinner";
import { invoke, LOCAL } from "@/lib/transport";
import { cn } from "@/lib/utils";

export type GhPhase = "waiting" | "code" | "failure";

/// The `gh` sign-in dialog's three states, drawn off the flow that drives
/// them so the demo can mount each one. Paper file "Wain — Design System" ›
/// Desktop p-2-0 › "GitHub sign-in dialog" (a6FM9): a large semibold title, the
/// code large in its own field with Copy beside it, Open GitHub primary in the
/// footer and Cancel quiet in every state. Focus lands on Cancel on open and
/// on the selected code when it arrives (the board's keyboard spec, a6FPG).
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
  const [fieldFocused, setFieldFocused] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => setCopied(false), [code, phase]);
  // The code arrives: focus and select it, so ⌘C and ⏎-to-copy both just work.
  useEffect(() => {
    if (phase !== "code") return;
    setFieldFocused(true);
    field.current?.focus();
    field.current?.select();
  }, [phase, code]);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <DialogContent
        showClose={false}
        className={cn("gap-4 sm:max-w-[440px]", layer)}
        overlayClassName={layer}
        onOpenAutoFocus={(e) => {
          // On open, focus lands on Cancel; the code takes it when it arrives.
          if (phase !== "waiting") return;
          e.preventDefault();
          cancel.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle className="text-lg font-semibold">{phase === "failure" ? "GitHub sign-in failed" : "Sign in to GitHub"}</DialogTitle>
        </DialogHeader>
        {phase === "waiting" && (
          <p aria-live="polite" className="flex items-center gap-2 text-ui text-muted-foreground">
            <Spinner className="size-4" />
            Getting a code from GitHub…
          </p>
        )}
        {phase === "code" && (
          <div className="flex flex-col gap-3">
            <p className="text-ui text-muted-foreground">Enter this code on GitHub.</p>
            <div className="flex items-center gap-3">
              <Input
                ref={field}
                readOnly
                aria-label="One-time code"
                value={code}
                // Focused, the field takes the board's full-strength 2px
                // outline; the ring token alone is too faint to read as one.
                style={{ borderColor: fieldFocused ? "var(--foreground)" : undefined }}
                onFocus={() => setFieldFocused(true)}
                onBlur={() => setFieldFocused(false)}
                className={cn(inputClassName, "h-auto min-w-0 flex-1 border-2 bg-foreground/5 px-[11px] py-[7px] font-mono text-[30px] leading-9 font-medium tracking-[0.02em] select-all dark:bg-black/30")}
              />
              <Button
                type="button"
                variant="outline"
                className="h-8 shrink-0 px-3"
                aria-label={copied ? "Copied" : "Copy one-time code"}
                onClick={() => {
                  void navigator.clipboard.writeText(code);
                  setCopied(true);
                }}
              >
                {copied ? "Copied" : "Copy"}
                {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              </Button>
            </div>
            <span aria-live="polite" className="sr-only">
              {copied ? "Code copied" : ""}
            </span>
            <p aria-live="polite" className="text-ui text-muted-foreground">
              Waiting for you to finish in your browser…
            </p>
          </div>
        )}
        {phase === "failure" && (
          <p role="alert" className="text-ui break-words text-destructive">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          <Button ref={cancel} type="button" variant="ghost" className="h-8 px-3 font-medium" onClick={onCancel}>
            Cancel
          </Button>
          {phase === "code" && (
            <Button type="button" className="h-8 px-3" onClick={onOpen}>
              Open GitHub
              <ArrowUpRight className="size-3" />
            </Button>
          )}
          {phase === "failure" && (
            <Button type="button" className="h-8 px-3" onClick={onRetry}>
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
/// process and returns focus to the setup row's Sign in; a failure shows
/// `gh`'s reason as it gave it.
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
    // Escape and Cancel return focus to Sign in on the GitHub CLI row.
    requestAnimationFrame(() => document.getElementById("gh-signin-action")?.focus());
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
