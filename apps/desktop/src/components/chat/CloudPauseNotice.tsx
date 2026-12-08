import { useState } from "react";
import { Check, CircleAlert, Pause } from "lucide-react";

import { Button } from "@/components/ui/button";
import Spinner from "@/components/ui/spinner";
import { changeCloudPause, type PausePhase, type PendingCloudReply } from "@/lib/cloudPause";
import type { ServerId } from "@/lib/transport";
import type { CloudMachine } from "@/types/events";

export function CloudPauseNotice({ machine, server, session, pause, reply, retry }: {
  machine: CloudMachine;
  server: ServerId;
  session: string;
  pause: PausePhase;
  reply?: PendingCloudReply;
  retry: () => void;
}) {
  const [error, setError] = useState(false);
  const failure = reply?.phase === "wake_failed" || reply?.phase === "send_failed";
  const paused = machine.phase === "paused" && machine.pausedFor !== "no_credit";
  let line: string;
  let detail: string | undefined;
  let action: React.ReactNode;
  let icon = <Pause aria-hidden className="size-4" />;
  if (failure) {
    line = reply.phase === "wake_failed" ? "Couldn’t wake the Cloud machine" : "Couldn’t send your message";
    detail = "Your draft is still here.";
    icon = <CircleAlert aria-hidden className="size-4" />;
    action = <Button size="sm" onClick={retry} aria-label="Retry sending message">Retry</Button>;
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
  } else if (reply?.phase === "sent") {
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
