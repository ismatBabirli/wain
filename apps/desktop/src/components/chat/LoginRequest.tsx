import { LogIn, Server, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import BotAvatar from "@/components/BotAvatar";
import { metricsOf } from "@/components/browser/ServerPage";
import type { Party } from "@/components/chat/PartyChip";
import MachineMark from "@/components/MachineMark";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSecretParties } from "@/hooks/useSecretParties";
import { activateTab, browserTabsOf, openInBrowser } from "@/lib/browser";
import { seededAvatar } from "@/lib/botAvatar";
import { isModClick } from "@/lib/platform";
import { browserHome, loginOpens, offerLogin, siteOf, startAppLogin, takeForLogin } from "@/lib/serverBrowser";
import { serverName } from "@/lib/servers";
import { invoke, LOCAL, serverOfSession } from "@/lib/transport";
import type { SecretTask } from "@/types/events";

/// An agent asking the reader to log in to a site with `wain browser ask`
/// (#168). Log in hands the reader the browser the session's agent drives:
/// its server's, or this app's own where the session is here (#210); another
/// machine's app's pane says to go there. What they type goes to the page and
/// never through the chat. Done in that pane answers the card, so it has no
/// answer of its own but Decline.
export default function LoginRequest({
  sessionId,
  requestId,
  what,
  reason,
  site,
  url,
  app,
  task,
}: {
  sessionId: string;
  requestId: string;
  what: string;
  reason?: string;
  site: string;
  url: string;
  /// The asker browses in its machine's Wain app, not a server's.
  app?: boolean;
  /// A bot's task on another machine asked; its browser is the one to drive.
  task?: SecretTask;
}) {
  const parties = useSecretParties();
  const asker: Party | null = task ? { id: task.sessionId, title: task.title, machine: task.machine } : null;
  const target = task?.sessionId ?? sessionId;
  const machine = task?.machine ?? machineOf(sessionId);
  const [sending, setSending] = useState<"login" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const logIn = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending("login");
    setError(null);
    try {
      const browser = parties.browserOf(target);
      const opens = loginOpens(browserHome(browser), !!app);
      if (opens === "here") {
        // This app's own browser: the page on the site, the agent's first,
        // and the strip's Done brings the reader back here.
        const tabs = browserTabsOf(browser);
        const onSite = tabs.find((t) => t.active && siteOf(t.url) === site) ?? tabs.find((t) => siteOf(t.url) === site);
        await (onSite ? activateTab(browser, onSite.id) : openInBrowser(browser, url, true));
        startAppLogin(browser, { machine, requestId, back: () => parties.showChat(sessionId) });
      } else if (opens === "take") {
        // Sized once the pane is up, as logging in ahead is; the take is what matters first.
        await takeForLogin(browser, site, url, metricsOf(window.innerWidth * 0.6, window.innerHeight * 0.7));
      }
      // Another machine's app's pane says where its pages are.
      parties.showBrowser(target);
      void invoke("track_feature", { feature: "browser_takeover", via: "ask" }).catch(() => undefined);
    } catch (e) {
      setError(String(e));
    } finally {
      inFlight.current = false;
      setSending(null);
    }
  };
  const decline = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending("decline");
    setError(null);
    try {
      await invoke("decline_browser_login", { sessionId, requestId });
    } catch (e) {
      setError(String(e));
      setSending(null);
    } finally {
      inFlight.current = false;
    }
  };

  // The asked-for browser's pane offers the same Log in while this card is up.
  const logInRef = useRef(logIn);
  logInRef.current = logIn;
  const browser = parties.browserOf(target);
  useEffect(() => offerLogin(browser, { requestId, site, logIn: () => void logInRef.current() }), [browser, requestId, site]);

  const busy = sending !== null;
  const declineButton = (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Decline"
          className="-my-0.5 shrink-0 rounded-lg text-muted-foreground"
          disabled={busy}
          onClick={() => void decline()}
        >
          <X className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">Decline</TooltipContent>
    </Tooltip>
  );
  // The secret card's shell: its fill, ring, 18px corners and inset.
  return (
    <div className="flex w-full max-w-lg flex-col gap-2 self-start">
      <div
        data-login-card
        className="flex w-full flex-col gap-[18px] rounded-[18px] border border-[var(--card-edge,var(--border))] bg-[var(--permission-card,var(--card))] px-[15px] pt-[13px] pb-[15px] shadow-[var(--shadow-raised-card,var(--shadow-card))]"
      >
        <div className="flex flex-col gap-3">
          {asker && (
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={(e) => parties.open(asker, isModClick(e))}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-sm leading-5 text-muted-foreground hover:text-foreground"
              >
                <BotAvatar still seed={asker.id} avatar={asker.avatar ?? seededAvatar(asker.id)} className="block size-4 shrink-0 scale-[1.18]" />
                <span className="truncate">{asker.title}</span>
                {asker.machine && <MachineMark machine={asker.machine} />}
              </button>
              {declineButton}
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex items-start gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-1.5">
                <LogIn className="my-0.5 size-4 shrink-0" aria-hidden />
                <p className="min-w-0 text-sm leading-5 font-medium wrap-anywhere">{what}</p>
              </div>
              {!asker && declineButton}
            </div>
            {reason && <p className="text-sm leading-5 text-muted-foreground wrap-anywhere">{reason}</p>}
            <p className="flex min-w-0 items-center gap-1.5 text-sm leading-5 text-muted-foreground">
              <Server className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">in {machine}'s browser</span>
            </p>
          </div>
        </div>
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Button size="sm" className="h-8 shrink-0 disabled:opacity-100" disabled={busy} onClick={() => void logIn()}>
              <LogIn className="size-4" aria-hidden />
              {sending === "login" ? "Opening…" : "Log in"}
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-ui text-destructive wrap-anywhere">
              {error}
            </p>
          )}
        </div>
      </div>
      <p className="px-[15px] text-ui text-muted-foreground">
        You type into {machine}'s browser. Your password stays out of chat. Every session on {machine} can use the
        login once you're done.
      </p>
    </div>
  );
}

/// Where the browser runs, as the server list names it.
function machineOf(sessionId: string): string {
  const server = serverOfSession(sessionId);
  return server === LOCAL ? "this machine" : serverName(server);
}
