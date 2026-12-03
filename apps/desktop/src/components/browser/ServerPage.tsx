import { SignalSlashIcon } from "@heroicons/react/16/solid";
import { ArrowLeft, ArrowRight, LogIn, MousePointer2, RotateCw, Server, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { LoadBar } from "@/components/browser/BrowserPane";
import Orb from "@/components/Orb";
import { Button } from "@/components/ui/button";
import { readLocalStorage, writeLocalStorage } from "@/hooks/useLocalStorage";
import { closeBlankTab, selectServerTab, useBlankTabs } from "@/lib/browser";
import { bareUrl } from "@/lib/history";
import { IS_MAC } from "@/lib/platform";
import { offlineSubject, serverName, useServers } from "@/lib/servers";
import {
  answerDialog,
  buttonName,
  done,
  googleRefusedLine,
  keyInput,
  modifiers,
  navServer,
  onFrame,
  openServerTab,
  pageChord,
  refusalHide,
  resize,
  selection,
  sendInput,
  take,
  toPage,
  unwatch,
  useAgentDoing,
  useDrivingHere,
  useLag,
  useLoginOffer,
  useServerBrowser,
  useServerSetup,
  watch,
  type FrameHeader,
  type Input,
  type Metrics,
  type RefusalHide,
  type ServerTab,
  type SetupFailure,
  type SetupView,
} from "@/lib/serverBrowser";
import { invoke, LOCAL, serverOfSession } from "@/lib/transport";
import { cn } from "@/lib/utils";
import { zoomLevel } from "@/lib/zoom";

const BAR = "flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-card px-2 text-ui";
const TOOL_BTN = "hover:bg-foreground/10 aria-expanded:bg-foreground/10";
const HINT_KEY = "wain.serverBrowserHint";

/// Every take-over and hand-back, by where it came from. Never a host or URL.
function track(feature: "browser_takeover" | "browser_handback", via?: "strip" | "ahead" | "ask") {
  void invoke("track_feature", { feature, via }).catch(() => undefined);
}

/// The page size a drive asks for: the stage in window points, at the
/// screen's own backing scale, so the page is drawn 1:1.
export function metricsOf(width: number, height: number): Metrics {
  const zoom = zoomLevel();
  return {
    width: Math.max(64, Math.round(width * zoom)),
    height: Math.max(64, Math.round(height * zoom)),
    scale: Math.min(3, Math.max(1, Math.round(window.devicePixelRatio / zoom))),
  };
}

function useVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const read = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, []);
  return visible;
}

/// A server session's browser tab, live: watched while the agent drives it,
/// driven once the reader takes over (#168).
export default function ServerPage({
  sessionId,
  tab,
  active,
  busy,
}: {
  sessionId: string;
  tab: ServerTab;
  active: boolean;
  /// The session is mid-turn, so an agent waits while the reader drives.
  busy: boolean;
}) {
  const browser = useServerBrowser(sessionId);
  const serverId = browser?.server ?? serverOfSession(sessionId);
  const server = useServers().find((s) => s.id === serverId);
  const name = serverName(serverId);
  const connected = server?.status === "connected";
  const driving = useDrivingHere(sessionId);
  const elsewhere = browser?.driver && !driving ? browser.driver : null;
  const doing = useAgentDoing(sessionId, tab.id);
  const lag = useLag(sessionId);
  const login = useLoginOffer(sessionId);
  const visible = useVisible();
  const [kept, setKept] = useState(false);
  const [hint, setHint] = useState(() => readLocalStorage<boolean>(HINT_KEY, true));
  const [error, setError] = useState<string | null>(null);
  // Google refused the server's browser (#209). Moved during render, so a Done
  // still on the refusal draws the line on its first frame.
  const refused = !!tab.googleRefused;
  const [hide, setHide] = useState<RefusalHide>({ hidden: false, refused, driving });
  if (hide.refused !== refused || hide.driving !== driving) setHide(refusalHide(hide, refused, driving));
  const mac = useServers().find((s) => s.app && s.id !== serverId);
  const refusal = refused && !hide.hidden ? googleRefusedLine(name, mac ? serverName(mac.id) : null, IS_MAC) : null;

  // The stage's room in CSS pixels, read before paint so the first frame
  // lands at its size.
  const stageRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const read = () => setRoom({ width: stage.clientWidth, height: stage.clientHeight });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);
  // Watching sits the frame on the sheet with a margin; driving fills it.
  const pad = driving ? 0 : 24;
  const box = { width: Math.max(0, room.width - pad), height: Math.max(0, room.height - pad) };

  // Frames only while the tab is on screen in a visible window.
  const streaming = active && visible && connected && box.width > 0 && box.height > 0;
  const dpr = window.devicePixelRatio || 1;
  const maxWidth = Math.round(box.width * dpr);
  const maxHeight = Math.round(box.height * dpr);
  useEffect(() => {
    if (!streaming) return;
    const timer = setTimeout(() => void watch(sessionId, tab.id, maxWidth, maxHeight).catch(() => undefined), 150);
    return () => clearTimeout(timer);
  }, [streaming, sessionId, tab.id, maxWidth, maxHeight]);
  useEffect(() => {
    if (!streaming) return;
    return () => void unwatch(sessionId, tab.id).catch(() => undefined);
  }, [streaming, sessionId, tab.id]);

  // A drive's page follows the stage, a moment after the reader stops dragging.
  useEffect(() => {
    if (!driving || !connected || room.width === 0) return;
    const timer = setTimeout(
      () => void resize(sessionId, tab.id, metricsOf(room.width, room.height)).catch(() => undefined),
      200,
    );
    return () => clearTimeout(timer);
  }, [driving, connected, sessionId, tab.id, room.width, room.height]);

  // "Kept on" lasts until the agent moves again.
  useEffect(() => {
    if (doing || driving) setKept(false);
  }, [doing, driving]);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const takeOver = () => {
    setError(null);
    void take(sessionId, tab.id, metricsOf(room.width, room.height))
      .then(() => {
        track("browser_takeover", "strip");
        inputRef.current?.focus({ preventScroll: true });
      })
      .catch((e: unknown) => setError(String(e)));
  };
  const handBack = () => {
    setError(null);
    void done(sessionId)
      .then((count) => {
        track("browser_handback");
        setKept(count > 0);
      })
      .catch((e: unknown) => setError(String(e)));
  };

  const dialog = driving ? tab.dialog : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ServerChrome sessionId={sessionId} tab={tab} driving={driving && connected} />
      {driving ? (
        <div className={BAR}>
          <MousePointer2 className="size-3.5 shrink-0" />
          <span className="font-medium">You're driving</span>
          <span className="text-muted-foreground">·</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {login ? "The agent waits for this login" : busy ? "The agent is paused" : "No agent is waiting"}
          </span>
          {lag !== null && (
            <span className="shrink-0 pr-1.5 text-muted-foreground">
              Slow · <span className="font-mono">{lag} ms</span>
            </span>
          )}
          <Button size="xs" className="shrink-0 px-2.5 text-ui font-medium" onClick={handBack} disabled={!connected}>
            Done
          </Button>
        </div>
      ) : login && !elsewhere ? (
        <div className={cn(BAR, "pr-1")}>
          <span className="flex size-3.5 shrink-0 items-center justify-center">
            <span className="size-2 rounded-full bg-accent-command shadow-[0_0_0_3px_color-mix(in_oklab,var(--accent-command)_22%,transparent)]" />
          </span>
          <span className="min-w-0 flex-1 truncate text-accent-command">The agent asks you to log in to {login.site}</span>
          <Button size="xs" className="shrink-0 px-2.5 text-ui font-medium" onClick={login.logIn} disabled={!connected}>
            Log in
          </Button>
        </div>
      ) : (
        <div className={BAR}>
          <Server className="size-3.5 shrink-0 text-muted-foreground" />
          {/* Google's own page set cookies as it refused: nothing worth "Kept on". */}
          {kept && !refused ? (
            <span className="min-w-0 flex-1 truncate">Kept on {name}</span>
          ) : (
            <>
              <span className="shrink-0">{name}</span>
              {(elsewhere || doing) && <span className="text-muted-foreground">·</span>}
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {elsewhere ? `Driving on ${elsewhere.device}` : doing ? `Agent is ${doing}` : ""}
              </span>
            </>
          )}
          <Button
            variant="ghost"
            size="xs"
            className={cn(TOOL_BTN, "shrink-0 text-ui font-medium")}
            onClick={takeOver}
            disabled={!connected}
          >
            Take over
          </Button>
        </div>
      )}
      {refusal ? (
        <div className={cn(BAR, "pr-1")}>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{refusal}</span>
          <Button
            variant="ghost"
            size="icon-xs"
            className={TOOL_BTN}
            aria-label="Dismiss"
            onClick={() => setHide({ ...hide, hidden: true })}
          >
            <X className="size-3.5 text-muted-foreground" />
          </Button>
        </div>
      ) : driving && hint && (
        <div className={cn(BAR, "pr-1")}>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            Passkeys don't work here. Use a password and a code.
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            className={TOOL_BTN}
            aria-label="Dismiss"
            onClick={() => {
              setHint(false);
              writeLocalStorage(HINT_KEY, false);
            }}
          >
            <X className="size-3.5 text-muted-foreground" />
          </Button>
        </div>
      )}
      {error && <p className="bg-card px-3 py-1.5 text-ui text-destructive">{error}</p>}
      <div
        ref={stageRef}
        className={cn(
          "relative flex min-h-0 flex-1 justify-center overflow-hidden",
          driving ? "items-stretch" : "items-start bg-surface-raised p-3",
        )}
      >
        <Live
          sessionId={sessionId}
          tab={tab.id}
          box={box}
          driving={driving && connected && !dialog}
          inputRef={inputRef}
        />
        {dialog && <PageDialog sessionId={sessionId} tab={tab.id} dialog={dialog} />}
        {server && !connected && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-background/80 text-ui">
            {server.on && server.status === "connecting" ? (
              <>
                <Orb state="searching" variant="lighthouse" speed={3} label="Reconnecting" size={24} />
                <div className="mt-1 font-medium">Reconnecting to {name}…</div>
                {driving && <p className="text-muted-foreground">Your input is paused.</p>}
              </>
            ) : (
              <>
                <SignalSlashIcon className="size-6 text-muted-foreground" />
                <div className="mt-1 font-medium">{offlineSubject(server)}</div>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-1"
                  onClick={() => void invoke("set_server_on", { id: server.id, on: true }, LOCAL).catch(console.error)}
                >
                  {server.on ? "Try again" : "Turn on"}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/// Back, forward, reload and the address, each the reader's only while they
/// drive: watching, the page is the agent's.
function ServerChrome({ sessionId, tab, driving }: { sessionId: string; tab: ServerTab; driving: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const go = (verb: "back" | "forward" | "reload" | "stop") => void navServer(sessionId, tab.id, verb).catch(() => undefined);
  return (
    <div className="relative flex h-9 shrink-0 items-center gap-0.5 border-b border-foreground/10 bg-card px-1.5 text-foreground">
      <LoadBar key={tab.id} loading={tab.loading} />
      <Button variant="ghost" size="icon-sm" className={TOOL_BTN} aria-label="Back" disabled={!driving} onClick={() => go("back")}>
        <ArrowLeft className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className={TOOL_BTN}
        aria-label="Forward"
        disabled={!driving}
        onClick={() => go("forward")}
      >
        <ArrowRight className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className={TOOL_BTN}
        aria-label={tab.loading ? "Stop" : "Reload"}
        disabled={!driving}
        onClick={() => go(tab.loading ? "stop" : "reload")}
      >
        {tab.loading ? <X className="size-3.5" /> : <RotateCw className="size-3.5" />}
      </Button>
      <form
        className="min-w-0 flex-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft?.trim()) void navServer(sessionId, tab.id, "go", draft.trim()).catch(() => undefined);
          setDraft(null);
          (document.activeElement as HTMLElement | null)?.blur();
        }}
      >
        <input
          value={draft ?? bareUrl(tab.url)}
          readOnly={!driving}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label="Address"
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => driving && e.target.select()}
          onBlur={() => setDraft(null)}
          className="h-7 w-full rounded-md bg-transparent px-2.5 font-mono text-ui outline-none transition-colors focus:bg-foreground/10 read-only:focus:bg-transparent"
        />
      </form>
    </div>
  );
}

/// The frames, drawn to fit `box`, and the reader's input while driving: a
/// transparent field over the frame holds the keyboard, so a paste and an
/// input method's composing arrive as they would in any page.
function Live({
  sessionId,
  tab,
  box,
  driving,
  inputRef,
}: {
  sessionId: string;
  tab: number;
  box: { width: number; height: number };
  driving: boolean;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const meta = useRef<FrameHeader["metadata"] | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(
    () =>
      onFrame(sessionId, tab, (bitmap, header) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
        meta.current = header.metadata;
        const { deviceWidth: width, deviceHeight: height } = header.metadata;
        setSize((was) => (was?.width === width && was.height === height ? was : { width, height }));
      }),
    [sessionId, tab],
  );

  // Fit, never enlarged past the page's own size.
  const fit = size ? Math.min(box.width / size.width, box.height / size.height, driving ? Infinity : 1) : 0;
  const shown = size ? { width: size.width * fit, height: size.height * fit } : null;

  // Input goes out in order, one call at a time; what queues meanwhile goes
  // in the next, a run of moves as its last.
  const queue = useRef<Input[]>([]);
  const sending = useRef(false);
  const send = (input: Input) => {
    const q = queue.current;
    const last = q[q.length - 1];
    if (input.type === "mouse" && input.action === "move" && last?.type === "mouse" && last.action === "move") q.pop();
    q.push(input);
    if (sending.current) return;
    sending.current = true;
    const flush = () => {
      const events = queue.current.splice(0);
      if (events.length === 0) {
        sending.current = false;
        return;
      }
      void sendInput(sessionId, tab, events).catch(() => undefined).finally(flush);
    };
    flush();
  };

  const point = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas || !meta.current) return null;
    return toPage(e.clientX, e.clientY, canvas.getBoundingClientRect(), meta.current);
  };
  const mouse = (e: React.PointerEvent, action: "down" | "up" | "move") => {
    const at = point(e);
    if (!at) return;
    send({
      type: "mouse",
      action,
      ...at,
      button: action === "move" ? undefined : buttonName(e.button),
      buttons: e.buttons,
      clickCount: action === "move" ? 0 : Math.max(1, e.detail),
      modifiers: modifiers(e),
    });
  };

  // Passive listeners cannot keep the app's own scroll off a wheel.
  useEffect(() => {
    const field = inputRef.current;
    if (!field || !driving) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const at = point(e);
      if (!at) return;
      const line = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      send({ type: "wheel", ...at, deltaX: e.deltaX * line, deltaY: e.deltaY * line, modifiers: modifiers(e) });
    };
    field.addEventListener("wheel", onWheel, { passive: false });
    return () => field.removeEventListener("wheel", onWheel);
  });

  // Keys held down when the field lost focus go up, or a ⌘ stays held in the page.
  const held = useRef(new Map<string, KeyboardEvent>());
  const composed = useRef(false);
  const keyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const k = e.nativeEvent;
    if (k.isComposing || k.keyCode === 229) return;
    if (k.metaKey && !k.ctrlKey && !k.altKey && /^[cvx]$/i.test(k.key)) {
      // The page's own clipboard is on the server; the reader's is here.
      if (k.key.toLowerCase() !== "v") {
        void selection(sessionId, tab)
          .then(({ text }) => (text ? navigator.clipboard.writeText(text) : undefined))
          .catch(() => undefined);
      }
      if (k.key.toLowerCase() !== "x") return;
    } else if (!pageChord(k)) return;
    e.preventDefault();
    e.stopPropagation();
    held.current.set(k.code, k);
    send(keyInput(k, "down"));
  };
  const keyUp = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const k = e.nativeEvent;
    if (!held.current.delete(k.code)) return;
    e.preventDefault();
    send(keyInput(k, "up"));
  };
  const blur = () => {
    for (const k of held.current.values()) send(keyInput(k, "up"));
    held.current.clear();
  };

  return (
    <div
      className={cn("relative shrink-0", !driving && "rounded-sm shadow-[0_0_0_1px_var(--border)]")}
      style={shown ? { width: shown.width, height: shown.height } : { width: 0, height: 0 }}
    >
      <canvas ref={canvasRef} className={cn("block size-full", !driving && "rounded-sm")} />
      {driving && (
        <textarea
          ref={inputRef}
          aria-label="The page"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="absolute inset-0 size-full cursor-default resize-none bg-transparent text-transparent caret-transparent outline-none focus:shadow-[inset_0_0_0_2px_var(--ring)]"
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.focus({ preventScroll: true });
            e.currentTarget.setPointerCapture(e.pointerId);
            mouse(e, "down");
          }}
          onPointerUp={(e) => mouse(e, "up")}
          onPointerMove={(e) => mouse(e, "move")}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={keyDown}
          onKeyUp={keyUp}
          onBlur={blur}
          onPaste={(e) => {
            e.preventDefault();
            const text = e.clipboardData.getData("text/plain");
            if (text) send({ type: "text", text });
          }}
          onCompositionUpdate={(e) =>
            send({ type: "compose", text: e.data, selectionStart: e.data.length, selectionEnd: e.data.length })
          }
          onCompositionEnd={(e) => {
            if (e.data) send({ type: "text", text: e.data });
            e.currentTarget.value = "";
            // WebKit writes the composed text in after this event; Chromium before.
            composed.current = true;
            setTimeout(() => (composed.current = false));
          }}
          onChange={(e) => {
            if ((e.nativeEvent as InputEvent).isComposing) return;
            // A key typed is sent from its keydown and never lands here; what
            // does is text with no key behind it: dictation, the emoji picker.
            const text = e.currentTarget.value;
            e.currentTarget.value = "";
            if (text && !composed.current) send({ type: "text", text });
          }}
        />
      )}
    </div>
  );
}

/// A page's `alert`, `confirm` or `prompt`, which the reader driving answers.
function PageDialog({ sessionId, tab, dialog }: { sessionId: string; tab: number; dialog: NonNullable<ServerTab["dialog"]> }) {
  const [text, setText] = useState(dialog.defaultPrompt ?? "");
  const answer = (accept: boolean) =>
    void answerDialog(sessionId, tab, accept, dialog.type === "prompt" ? text : undefined).catch(() => undefined);
  return (
    <div className="absolute inset-0 flex items-start justify-center bg-black/50 pt-16">
      <form
        className="flex w-full max-w-100 flex-col gap-4 rounded-xl border border-border bg-popover p-5 text-ui text-popover-foreground shadow-lg backdrop-blur-xl"
        onSubmit={(e) => {
          e.preventDefault();
          answer(true);
        }}
      >
        <p className="whitespace-pre-wrap break-words">
          {dialog.type === "beforeunload" ? "Leave this page? Changes you made may not be saved." : dialog.message}
        </p>
        {dialog.type === "prompt" && (
          <input
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            className="h-7 rounded-md border border-input bg-transparent px-2 outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
          />
        )}
        <div className="flex justify-end gap-2">
          {dialog.type !== "alert" && (
            <Button type="button" variant="outline" size="sm" onClick={() => answer(false)}>
              Cancel
            </Button>
          )}
          <Button type="submit" size="sm" autoFocus={dialog.type !== "prompt"}>
            {dialog.type === "beforeunload" ? "Leave" : "OK"}
          </Button>
        </div>
      </form>
    </div>
  );
}

const SETUP_REASONS: Record<SetupFailure, string> = {
  disk: "Its disk is full.",
  network: "It couldn't reach its download server.",
  unsupported: "This server's system isn't supported yet.",
  other: "Something went wrong while setting up.",
};

/// A server still fetching its browser (#169), or one that could not, in the
/// server's own name. `waiting` is a site the reader asked for meanwhile.
function SetupState({
  name,
  view,
  waiting,
  onRetry,
}: {
  name: string;
  view: SetupView;
  waiting: boolean;
  onRetry: () => void;
}) {
  if (view.kind === "setting_up") {
    return (
      <div role="status" className="flex flex-col gap-2 p-2">
        <div className="font-medium">
          {name} is setting up its browser ({view.percent}%)
        </div>
        <div className="h-1 w-full overflow-hidden rounded-full bg-foreground/20">
          <div className="h-full bg-primary transition-[width]" style={{ width: `${view.percent}%` }} />
        </div>
        <p className="text-muted-foreground">
          This happens once.{waiting && " Your login will open when it's done."}
        </p>
      </div>
    );
  }
  const reason = view.reason === "network" && view.host ? `It couldn't reach ${view.host}.` : SETUP_REASONS[view.reason];
  return (
    <div role="alert" className="flex flex-col gap-2 p-2 [overflow-wrap:anywhere]">
      <div className="text-chat/[22px] font-medium">{name} couldn't set up its browser</div>
      <p className="text-muted-foreground">{reason}</p>
      {view.reason === "unsupported" && (
        <p className="text-muted-foreground">The server browser runs on Linux and macOS (x86_64, arm64) and Windows (x86_64).</p>
      )}
      {view.retry && (
        <Button
          variant="ghost"
          size="sm"
          className="min-w-11 self-start text-ui text-accent-command hover:text-accent-command"
          onClick={onRetry}
        >
          Retry
        </Button>
      )}
    </div>
  );
}

/// The new tab's way into a server session's own browser: a site opened
/// there with the reader already driving, to log in before the agent needs
/// it. While the server sets its browser up, the site waits and opens once it
/// is ready. An older server says what it lacks instead.
export function LoginAhead({ sessionId }: { sessionId: string }) {
  const serverId = serverOfSession(sessionId);
  const server = useServers().find((s) => s.id === serverId);
  const [open, setOpen] = useState(false);
  const [site, setSite] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [waiting, setWaiting] = useState<string | null>(null);
  const blank = useBlankTabs(sessionId).active;
  const live = serverId !== LOCAL && server?.status === "connected" && !!server.liveBrowser;
  const setup = useServerSetup(live ? serverId : null);
  const settingUp = setup.view !== null;

  const openSite = (url: string) => {
    setOpening(true);
    setError(null);
    setWaiting(url);
    void openServerTab(sessionId, url)
      .then(async ({ tab }) => {
        setWaiting(null);
        // Opened in the server's app instead (#210), where the pane says so.
        if (tab === null) return;
        // Sized once the pane is up; the take is what matters first.
        await take(sessionId, tab, metricsOf(window.innerWidth * 0.6, window.innerHeight * 0.7));
        selectServerTab(sessionId, tab);
        // The new tab it was opened from becomes that page, as a Mac page does.
        if (blank !== null) closeBlankTab(sessionId, blank, false);
        track("browser_takeover", "ahead");
        setOpen(false);
        setSite("");
      })
      .catch(async (e: unknown) => {
        // Refused for want of a browser: the setup state says so, and the
        // site waits for it. Anything else is the reader's to read.
        if (await setup.check()) return;
        setWaiting(null);
        setError(String(e));
      })
      .finally(() => setOpening(false));
  };
  // A site refused because the browser was not there yet opens once it is.
  const held = useRef(false);
  useEffect(() => {
    if (settingUp) held.current = true;
    else if (held.current && waiting && !opening) {
      held.current = false;
      openSite(waiting);
    }
  });

  if (!live) {
    if (server?.status === "connected" && serverId !== LOCAL) {
      return <p className="px-2 text-muted-foreground">Update {serverName(serverId)} to watch and drive its browser here.</p>;
    }
    return null;
  }
  const name = serverName(serverId);
  const submit = () => {
    if (!site.trim() || opening) return;
    openSite(site.trim());
  };
  return (
    <section className="flex flex-col gap-0.5">
      <h3 className="flex items-center gap-1.5 px-2 pb-1 text-muted-foreground">
        <Server className="size-3.5 shrink-0" />
        {name}'s browser
      </h3>
      {setup.view ? (
        <SetupState name={name} view={setup.view} waiting={!!waiting} onRetry={setup.retry} />
      ) : open ? (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            autoFocus
            value={site}
            placeholder="Site, e.g. linear.app"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => setSite(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
            className="h-7 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/50"
          />
          <Button type="submit" size="sm" className="shrink-0" disabled={!site.trim() || opening}>
            Open
          </Button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="flex min-h-7 items-center gap-2 rounded-md px-2 text-left hover:bg-foreground/5"
        >
          <LogIn className="size-3.5 shrink-0 text-muted-foreground" />
          Log in to a site…
        </button>
      )}
      {error && <p className="px-2 text-destructive">{error}</p>}
    </section>
  );
}
