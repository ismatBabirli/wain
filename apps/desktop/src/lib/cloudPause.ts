import { useEffect, useState } from "react";

import type { Attachment } from "@/types/events";
import { channel } from "@/lib/channel";
import { invoke, LOCAL, type ServerId } from "@/lib/transport";

export type PausePhase = "scheduled" | "pausing" | "failed" | null;
export type PauseAction = "now" | "after_reply" | "stop" | "cancel" | "retry";
export type CloudReplyPhase = "waking" | "sending" | "wake_failed" | "send_failed" | "sent";
export type PendingCloudReply = { id: string; text: string; attachments: Attachment[]; phase: CloudReplyPhase };

export const cloudReplies = new Map<string, PendingCloudReply>();

const pauseChanged = channel<{ server: ServerId; phase: PausePhase }>();

export function useCloudPause(server: ServerId, awake: boolean, connected: boolean) {
  const [read, setRead] = useState<{ server: ServerId; phase: PausePhase }>();
  const phase = awake && read?.server === server ? read.phase : null;
  useEffect(() => pauseChanged.subscribe(setRead), []);
  useEffect(() => {
    if (!awake) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (phase === "pausing" || !connected) await invoke("refresh_cloud_machines", {}, LOCAL).catch(() => {});
      if (connected) {
        const read = await invoke<{ phase: PausePhase }>("cloud_task_pause_status", {}, server).catch(() => null);
        if (live && read) setRead({ server, phase: read.phase });
      }
      if (live) timer = setTimeout(poll, phase === "pausing" ? 1000 : 2500);
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [server, awake, connected, phase]);
  return phase;
}

export async function changeCloudPause(server: ServerId, sessionId: string, action: PauseAction) {
  const { phase } = await invoke<{ phase: PausePhase }>("cloud_task_pause", { sessionId, action }, server);
  pauseChanged.emit({ server, phase });
}
