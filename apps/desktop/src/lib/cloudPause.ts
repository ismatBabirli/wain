import { useEffect, useState } from "react";

import type { Attachment, SendOutcome } from "@/types/events";
import { channel } from "@/lib/channel";
import { invoke, LOCAL, qualify, splitPath, type ServerId } from "@/lib/transport";

export type PausePhase = "scheduled" | "pausing" | "failed" | null;
export type PauseAction = "now" | "after_reply" | "stop" | "cancel" | "retry";
export type CloudReplyPhase = "waking" | "sending" | "dispatching" | "wake_failed" | "send_failed" | "sent";
export type PendingCloudReply = {
  id: string;
  text: string;
  attachments: Attachment[];
  attachmentPayload?: (string | null)[];
  phase: CloudReplyPhase;
};
export type CloudMessageStatus = SendOutcome & { uncertain?: boolean };

const cloudReplies = new Map<string, PendingCloudReply>();

function replyKey(server: ServerId, session: string) {
  return `wain.cloudReply.${JSON.stringify([server, session])}`;
}

/// A restart leaves an interrupted reply ready to reconcile with the same message ID.
export function readCloudReply(server: ServerId, session: string): PendingCloudReply | undefined {
  const reply = storedCloudReply(server, session);
  return reply && !queuedCloudReplies(server, session).some((item) => item.id === reply.id) ? reply : undefined;
}

function storedCloudReply(server: ServerId, session: string): PendingCloudReply | undefined {
  const key = replyKey(server, session);
  const live = cloudReplies.get(key);
  if (live) return live;
  try {
    const stored = localStorage.getItem(key);
    if (!stored) return;
    const reply = JSON.parse(stored) as PendingCloudReply;
    const phase = reply.phase === "waking" || reply.phase === "wake_failed" ? "wake_failed" : "send_failed";
    return { ...reply, phase };
  } catch {
    return undefined;
  }
}

/// Keeps the pending payload alongside its identity until the server acknowledges it.
export function writeCloudReply(server: ServerId, session: string, reply?: PendingCloudReply) {
  const key = replyKey(server, session);
  if (reply && reply.phase !== "sent") {
    const attachments = reply.attachments.map((file) => ({ ...file, preview: null }));
    localStorage.setItem(key, JSON.stringify({ ...reply, attachments }));
  } else {
    localStorage.removeItem(key);
  }
  if (reply) cloudReplies.set(key, reply);
  else cloudReplies.delete(key);
}

/// Queue admission keeps the payload until the matching handoff has finished.
export function queuedCloudReplies(server: ServerId, session: string): PendingCloudReply[] {
  const stored = localStorage.getItem(`${replyKey(server, session)}.queued`);
  return stored ? JSON.parse(stored) : [];
}

export function updateQueuedCloudReply(server: ServerId, session: string, id: string, reply?: PendingCloudReply) {
  const key = `${replyKey(server, session)}.queued`;
  const all = queuedCloudReplies(server, session).filter((message) => message.id !== id);
  if (reply) all.push({ ...reply, attachments: reply.attachments.map((file) => ({ ...file, preview: null })) });
  if (all.length) localStorage.setItem(key, JSON.stringify(all));
  else localStorage.removeItem(key);
}

export function failedCloudReplies(server: ServerId, session: string): PendingCloudReply[] {
  const queued = queuedCloudReplies(server, session);
  return storedCloudFailures(server, session).filter((reply) => !queued.some((item) => item.id === reply.id));
}

function storedCloudFailures(server: ServerId, session: string): PendingCloudReply[] {
  const stored = localStorage.getItem(`${replyKey(server, session)}.failed`);
  const failed: PendingCloudReply[] = stored ? JSON.parse(stored) : [];
  const interrupted = readCloudReply(server, session);
  if (interrupted && (interrupted.phase === "wake_failed" || interrupted.phase === "send_failed") &&
      !failed.some((reply) => reply.id === interrupted.id)) return [...failed, interrupted];
  return failed;
}

/// Keeps recovery ordered when an unrelated send succeeds or another queued reply fails.
export function updateFailedCloudReply(server: ServerId, session: string, id: string, reply?: PendingCloudReply) {
  const failed = storedCloudFailures(server, session);
  const existing = failed.findIndex((item) => item.id === id);
  if (reply) {
    const safe = { ...reply, attachments: reply.attachments.map((file) => ({ ...file, preview: null })) };
    if (existing === -1) failed.push(safe);
    else failed[existing] = safe;
  } else if (existing !== -1) {
    failed.splice(existing, 1);
  }
  const key = `${replyKey(server, session)}.failed`;
  if (failed.length) localStorage.setItem(key, JSON.stringify(failed));
  else localStorage.removeItem(key);
}

export function matchesCloudReply(reply: PendingCloudReply, text: string, attachments: Attachment[]) {
  return text === reply.text && attachments.length === reply.attachments.length &&
    attachments.every((attachment, i) => attachment.path === reply.attachments[i].path);
}

export function isCloudReplyInFlight(phase?: CloudReplyPhase) {
  return phase === "waking" || phase === "sending" || phase === "dispatching";
}

async function snapshotAttachment(path: string, server: ServerId) {
  return qualify(await invoke<string>("snapshot_cloud_attachment", { path }, server), server);
}

/// Bind local bytes before waking. A server-owned source can only be copied once it is awake.
export async function bindCloudReplyAttachments(attachments: Attachment[]) {
  return Promise.all(attachments.map(({ path }) =>
    splitPath(path).server === LOCAL ? snapshotAttachment(path, LOCAL) : null));
}

/// A saved ID without a known attachment payload can only reconcile a server receipt.
export async function finishCloudReplyAttachments(reply: PendingCloudReply, server: ServerId, firstAttempt = false) {
  if (!reply.attachments.length) return [];
  if (reply.attachmentPayload?.length !== reply.attachments.length) throw new Error("Couldn’t send your message");
  return Promise.all(reply.attachmentPayload.map((snapshot, index) => {
    if (snapshot !== null) return snapshot;
    if (!firstAttempt) throw new Error("Couldn’t send your message");
    const { path } = reply.attachments[index];
    if (splitPath(path).server !== server) throw new Error("This file is on another server.");
    return snapshotAttachment(path, server);
  }));
}

/// Keeps an uncertain or failed handoff on the existing retry surface under its original ID.
export function reconcileQueuedCloudReply(server: ServerId, session: string, reply: PendingCloudReply, status: CloudMessageStatus | null) {
  // Cancel can remove the local record while the status read is out.
  if (status?.queued || !queuedCloudReplies(server, session).some((item) => item.id === reply.id)) return false;
  const delivered = status !== null && !status.uncertain;
  if (!delivered) updateFailedCloudReply(server, session, reply.id, { ...reply, phase: "send_failed" });
  else updateFailedCloudReply(server, session, reply.id);
  const active = storedCloudReply(server, session);
  if (active?.id === reply.id && !isCloudReplyInFlight(active.phase)) writeCloudReply(server, session);
  if (delivered && !storedCloudReply(server, session) && reply.phase === "wake_failed") {
    writeCloudReply(server, session, { ...reply, phase: "sent" });
  }
  updateQueuedCloudReply(server, session, reply.id);
  return true;
}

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
