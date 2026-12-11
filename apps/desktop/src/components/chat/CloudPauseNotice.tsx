import { useId, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, CircleAlert, Clock, Pause, RotateCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import Spinner from "@/components/ui/spinner";
import { changeCloudPause, hasCloudReplyPayload, ordinaryCloudFailure, type CloudRecoveryStatus, type PausePhase, type PendingCloudReply } from "@/lib/cloudPause";
import type { ServerId } from "@/lib/transport";
import type { CloudMachine } from "@/types/events";

export function CloudPauseNotice({ machine, server, session, pause, reply, saved, confirmation, sending, retry, check, focusComposer }: {
  machine: CloudMachine;
  server: ServerId;
  session: string;
  pause: PausePhase;
  reply?: PendingCloudReply;
  saved: PendingCloudReply[];
  confirmation?: PendingCloudReply;
  sending: boolean;
  retry: (reply: PendingCloudReply) => Promise<void>;
  check: (id: string) => Promise<CloudRecoveryStatus>;
  focusComposer: () => void;
}) {
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [checking, setChecking] = useState<string>();
  const [retrying, setRetrying] = useState<string>();
  const [feedback, setFeedback] = useState<{ id: string; message: string }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const focused = useRef<"navigation" | "detail" | null>(null);
  const previous = useRef({ id: undefined as string | undefined, index: 0, count: 0 });
  const detailId = useId();
  const ordinary = ordinaryCloudFailure(saved);
  const index = saved.findIndex((entry) => entry.id === selected);
  const position = index >= 0 ? index : Math.min(previous.current.index, Math.max(0, saved.length - 1));
  const item = saved[position];
  const extended = item && !ordinary;
  const confirmationText = confirmation && (saved.length ? `${timeLabel(confirmation)} sent.` : "Sent");
  useLayoutEffect(() => {
    const last = previous.current;
    const removed = last.id !== undefined && !saved.some((entry) => entry.id === last.id);
    if (item?.id !== selected) setSelected(item?.id);
    previous.current = { id: item?.id, index: position, count: saved.length };
    const lostNavigation = focused.current === "navigation" && last.count > 1 && saved.length <= 1;
    const lostDetail = focused.current === "detail" && removed;
    if (!focused.current || (item && !lostDetail && !lostNavigation)) return;
    if (item) heading.current?.focus();
    else {
      focused.current = null;
      focusComposer();
    }
  }, [item?.id, position, saved, selected, focusComposer]);
  if (extended) {
    const time = timeLabel(item);
    const uncertain = item.phase === "unconfirmed";
    const canAct = uncertain || hasCloudReplyPayload(item);
    const busy = uncertain ? checking === item.id : retrying === item.id;
    const action = uncertain ? busy ? "Checking status…" : "Check status" : busy ? "Retrying…" : "Retry";
    const title = uncertain ? "Delivery unconfirmed" : failureTitle(item);
    const select = (next: number) => {
      if (!saved[next]) return;
      setSelected(saved[next].id);
    };
    const act = async () => {
      if (!canAct || busy || (!uncertain && sending) || checking || retrying) return;
      setFeedback(undefined);
      if (!uncertain) {
        setRetrying(item.id);
        try { await retry(item); } finally { setRetrying(undefined); }
        return;
      }
      setChecking(item.id);
      try {
        const status = await check(item.id);
        if (status === "queued" || status === "unconfirmed") {
          setFeedback({ id: item.id, message: "Delivery still unconfirmed. Your message is saved." });
        }
      } catch {
        setFeedback({ id: item.id, message: "Couldn’t check delivery. Try again." });
      } finally {
        setChecking(undefined);
      }
    };
    return <div className="mx-auto w-full max-w-3xl px-4 pb-2">
      {confirmationText && <div role="status" className="mb-[7px] flex items-center gap-2 text-ui text-muted-foreground">
        <Check aria-hidden className="size-4 text-accent-add" /> {confirmationText}
      </div>}
      <section className="grid gap-[7px] rounded-xl border border-border bg-card p-[11px] text-ui"
        aria-label="Saved messages" onFocusCapture={(event) => {
          focused.current = (event.target as Element).closest("[data-saved-navigation]") ? "navigation" : "detail";
        }}
        onBlurCapture={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null;
        }}>
        {saved.length > 1 && <div className="flex flex-wrap items-center justify-between gap-2">
          <span aria-hidden className="font-semibold">Saved message {position + 1} of {saved.length}</span>
          <div className="flex gap-1" data-saved-navigation>
            <Button size="sm" variant="outline" aria-label="Older saved message" aria-disabled={position === 0}
              className="h-[34px] aria-disabled:opacity-50" onClick={() => select(position - 1)}>
              <ChevronLeft aria-hidden /> Older
            </Button>
            <Button size="sm" variant="outline" aria-label="Newer saved message" aria-disabled={position === saved.length - 1}
              className="h-[34px] aria-disabled:opacity-50" onClick={() => select(position + 1)}>
              Newer <ChevronRight aria-hidden />
            </Button>
          </div>
        </div>}
        <h3 ref={heading} tabIndex={-1} className="flex items-center gap-2 font-medium">
          {uncertain ? <Clock className="size-4 text-accent-command" aria-hidden /> :
            <CircleAlert className="size-4 text-destructive" aria-hidden />} {title}
        </h3>
        <div id={detailId} className="text-muted-foreground">{time}</div>
        <div className="max-h-[24vh] select-text overflow-auto overscroll-contain rounded-lg border border-border bg-background px-3 py-2"
          tabIndex={0} aria-labelledby={detailId}>
          <div className="whitespace-pre-wrap break-words">{item.text}</div>
          {item.attachments.length > 0 && <ul aria-label="Attachments" className="mt-1 break-words text-muted-foreground">
            {item.attachments.map((attachment) => <li key={attachment.path}>{attachment.name}</li>)}
          </ul>}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground">{uncertain ? "We couldn’t confirm whether this message was sent." : "Your message is saved."}</span>
          {canAct && <Button size="sm" variant="outline" className="h-[34px]"
            aria-label={uncertain ? `Check delivery status for ${time.toLowerCase()}` : `Retry ${time.toLowerCase()}`}
            aria-disabled={!!(checking || retrying || (!uncertain && sending))} onClick={() => void act()}>
            {!uncertain && <RotateCw aria-hidden />} {action}
          </Button>}
        </div>
        <div role="status" className="sr-only">
          {saved.length > 1 && `Saved message ${position + 1} of ${saved.length}. `}
          {title}. {time}.
        </div>
        {feedback?.id === item.id && <div role="status" className="text-muted-foreground">{feedback.message}</div>}
      </section>
    </div>;
  }
  const failure = !!ordinary;
  const paused = machine.phase === "paused" && machine.pausedFor !== "no_credit";
  let line: string;
  let detail: string | undefined;
  let action: React.ReactNode;
  let icon = <Pause aria-hidden className="size-4" />;
  if (failure) {
    line = failureTitle(ordinary);
    detail = "Your draft is still here.";
    icon = <CircleAlert aria-hidden className="size-4" />;
    if (hasCloudReplyPayload(ordinary)) {
      action = <Button size="sm" disabled={sending} onClick={() => void retry(ordinary)} aria-label="Retry sending message">{sending ? "Retrying…" : "Retry"}</Button>;
    }
  } else if (reply?.phase === "waking") {
    line = machine.phase === "saved" ? "Restoring Cloud machine…" : "Waking Cloud machine…";
    detail = "Your message will send when the machine is ready.";
    icon = <Spinner className="size-4" />;
  } else if (pause === "scheduled") {
    line = "Pause scheduled";
    detail = "This reply will finish before the machine pauses. Queued messages will wait.";
    action = <Button size="sm" variant="ghost" onClick={() => {
      setError(false);
      void changeCloudPause(server, session, "cancel").catch(() => setError(true));
    }}>Cancel scheduled pause</Button>;
  } else if (pause === "pausing" && !paused) {
    line = "Pausing…";
    icon = <Spinner className="size-4" />;
  } else if (paused) {
    line = "Cloud machine paused";
    detail = "Your conversation and machine are kept. Send a message to wake it.";
  } else if (reply?.phase === "sent" || confirmationText) {
    line = "Sent";
    icon = <Check aria-hidden className="size-4" />;
  } else {
    return null;
  }
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-2">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-ui">
        {icon}
        <div className="min-w-0 grow" role={failure ? "alert" : "status"}>
          <div className="font-medium">{line}</div>
          {detail && <div className="text-muted-foreground">{detail}</div>}
        </div>
        {action}
        {error && <div role="alert" className="basis-full text-destructive">Couldn’t cancel the scheduled pause.</div>}
      </div>
    </div>
  );
}

function failureTitle(reply: PendingCloudReply) {
  return reply.phase === "wake_failed" ? "Couldn’t wake the Cloud machine" : "Couldn’t send your message";
}

function timeLabel(reply: PendingCloudReply) {
  return reply.createdAt ? `Message from ${new Date(reply.createdAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : "Saved message";
}
