import { useEffect, useState } from "react";

import type { Attachment, SendOutcome } from "@/types/events";
import { channel } from "@/lib/channel";
import { invoke, LOCAL, qualify, splitPath, type ServerId } from "@/lib/transport";

export type PausePhase = "scheduled" | "pausing" | "failed" | null;
export type PauseAction = "now" | "after_reply" | "stop" | "cancel" | "retry";
export type CloudReplyPhase = "waking" | "sending" | "dispatching" | "wake_failed" | "send_failed" | "unconfirmed" | "sent";
export type PendingCloudReply = {
  id: string;
  text: string;
  attachments: Attachment[];
  attachmentPayload?: (string | null)[];
  deliveryAttachments?: string[];
  createdAt?: number;
  attempted?: boolean;
  detached?: boolean;
  composerSubmission?: boolean;
  phase: CloudReplyPhase;
};
export type CloudMessageStatus = SendOutcome & { uncertain?: boolean };
export type CloudRecoveryStatus = "queued" | "sent" | "retryable" | "unconfirmed";

const cloudReplies = new Map<string, PendingCloudReply>();
const confirmations = new Map<string, PendingCloudReply>();
const queueChanged = channel<void>();
const replyPrefix = "wain.cloudReply.";
const queueSuffix = ".queued";

type CloudReplyScope = { server: ServerId; session: string; replyId: string };
type CloudSnapshot = CloudReplyScope & { owner: ServerId; snapshotId: string };
const snapshotPrefix = "wain.cloudReplySnapshot.";
const releasePasses = new Map<ServerId, boolean>();
let reclaimScheduled = false;

function replyKey(server: ServerId, session: string) {
  return replyPrefix + JSON.stringify([server, session]);
}

function cloudSnapshots(): CloudSnapshot[] {
  const snapshots: CloudSnapshot[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(snapshotPrefix)) continue;
    const saved = localStorage.getItem(key);
    if (saved) snapshots.push(JSON.parse(saved));
  }
  return snapshots;
}

/// Retry releases after restart or reconnect without waking a paused machine.
export function scheduleCloudAttachmentReclaim() {
  if (reclaimScheduled) return;
  reclaimScheduled = true;
  queueMicrotask(() => {
    reclaimScheduled = false;
    void reclaimCloudAttachments();
  });
}

async function reclaimCloudAttachments(onlyOwner?: ServerId) {
  const eligible = new Map<ServerId, string[]>();
  for (const { server, session, replyId, owner, snapshotId } of cloudSnapshots()) {
    if (onlyOwner !== undefined && owner !== onlyOwner) continue;
    const key = replyKey(server, session);
    const active = localStorage.getItem(key);
    const failed = localStorage.getItem(`${key}.failed`);
    const referenced = (active && (JSON.parse(active) as PendingCloudReply).id === replyId) ||
      queuedCloudReplies(server, session).some((reply) => reply.id === replyId) ||
      (failed && (JSON.parse(failed) as PendingCloudReply[]).some((reply) => reply.id === replyId));
    if (referenced) continue;
    if (releasePasses.has(owner)) {
      releasePasses.set(owner, true);
      continue;
    }
    let ids = eligible.get(owner);
    if (!ids) eligible.set(owner, ids = []);
    ids.push(snapshotId);
  }
  await Promise.all([...eligible].map(async ([owner, snapshotIds]) => {
    releasePasses.set(owner, false);
    try {
      await invoke("release_cloud_attachments", { snapshotIds }, owner);
      for (const id of snapshotIds) localStorage.removeItem(snapshotPrefix + id);
    } catch {
      // A disconnected owner can release the snapshots the next time it connects.
    } finally {
      const pendingPass = releasePasses.get(owner);
      releasePasses.delete(owner);
      if (pendingPass) void reclaimCloudAttachments(owner);
    }
  }));
}

/// Clears recovery when the task is deleted, including a deletion from another client.
export function discardCloudReplies(server: ServerId, session: string) {
  const key = replyKey(server, session);
  cloudReplies.delete(key);
  confirmations.delete(key);
  localStorage.removeItem(key);
  localStorage.removeItem(key + queueSuffix);
  localStorage.removeItem(`${key}.failed`);
  scheduleCloudAttachmentReclaim();
  queueChanged.emit();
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
    const phase = reply.phase === "waking" || reply.phase === "wake_failed" ? "wake_failed"
      : reply.phase === "unconfirmed" || reply.phase === "dispatching" || reply.attempted !== false ? "unconfirmed" : "send_failed";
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
  scheduleCloudAttachmentReclaim();
}

/// Queue admission keeps the payload until the matching handoff has finished.
export function queuedCloudReplies(server: ServerId, session: string): PendingCloudReply[] {
  const stored = localStorage.getItem(replyKey(server, session) + queueSuffix);
  return stored ? JSON.parse(stored) : [];
}

export function updateQueuedCloudReply(server: ServerId, session: string, id: string, reply?: PendingCloudReply) {
  const key = replyKey(server, session) + queueSuffix;
  const all = queuedCloudReplies(server, session).filter((message) => message.id !== id);
  if (reply) all.push({ ...reply, attachments: reply.attachments.map((file) => ({ ...file, preview: null })) });
  if (all.length) localStorage.setItem(key, JSON.stringify(all));
  else localStorage.removeItem(key);
  scheduleCloudAttachmentReclaim();
  queueChanged.emit();
}

export function failedCloudReplies(server: ServerId, session: string): PendingCloudReply[] {
  const queued = new Map(queuedCloudReplies(server, session).map((item) => [item.id, item]));
  return storedCloudFailures(server, session).flatMap((reply) => {
    const held = queued.get(reply.id);
    if (!held) return [reply];
    return held.detached ? [{ ...reply, phase: "unconfirmed" as const, detached: true }] : [];
  }).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) ||
    (a.createdAt !== undefined && b.createdAt !== undefined ? a.id.localeCompare(b.id) : 0));
}

function storedCloudFailures(server: ServerId, session: string): PendingCloudReply[] {
  const stored = localStorage.getItem(`${replyKey(server, session)}.failed`);
  const failed: PendingCloudReply[] = stored ? JSON.parse(stored) : [];
  const interrupted = readCloudReply(server, session);
  if (interrupted && !isCloudReplyInFlight(interrupted.phase) && interrupted.phase !== "sent" &&
      !failed.some((reply) => reply.id === interrupted.id)) return [...failed, interrupted];
  return failed;
}

/// Keeps recovery ordered when an unrelated send succeeds or another queued reply fails.
export function updateFailedCloudReply(server: ServerId, session: string, id: string, reply?: PendingCloudReply) {
  const failed = storedCloudFailures(server, session);
  const existing = failed.findIndex((item) => item.id === id);
  if (reply) {
    if (!failed.length) confirmations.delete(replyKey(server, session));
    const safe = { ...reply, detached: reply.detached || reply.phase === "unconfirmed" || failed[existing]?.detached,
      attachments: reply.attachments.map((file) => ({ ...file, preview: null })) };
    if (existing === -1) failed.push(safe);
    else failed[existing] = safe;
  } else if (existing !== -1) {
    failed.splice(existing, 1);
  }
  const key = `${replyKey(server, session)}.failed`;
  if (failed.length) localStorage.setItem(key, JSON.stringify(failed.length > 1 ? failed.map((item) => ({ ...item, detached: true })) : failed));
  else localStorage.removeItem(key);
  scheduleCloudAttachmentReclaim();
}

export function ordinaryCloudFailure(replies: PendingCloudReply[]) {
  const [reply] = replies;
  return replies.length === 1 && !reply.detached && reply.phase !== "unconfirmed" ? reply : undefined;
}

/// A composer send that no longer matches the ordinary failure supersedes it:
/// drop it if it never reached the server, else keep it off the auto-restore
/// path while its Retry stays available in the saved-messages card.
export function resolveReplacedCloudFailure(server: ServerId, session: string, reply: PendingCloudReply) {
  if (!reply.attempted) updateFailedCloudReply(server, session, reply.id);
  else updateFailedCloudReply(server, session, reply.id, { ...reply, detached: true });
}

export function hasCloudReplyPayload(reply: PendingCloudReply) {
  if (!reply.attachments.length) return true;
  const paths = reply.deliveryAttachments ?? reply.attachmentPayload;
  return !!paths && paths.length === reply.attachments.length && paths.every((path) => !!path);
}

export function cloudReplyConfirmation(server: ServerId, session: string) {
  return confirmations.get(replyKey(server, session));
}

export function confirmCloudReply(server: ServerId, session: string, id: string, queued?: PendingCloudReply) {
  const saved = storedCloudFailures(server, session).find((item) => item.id === id) ?? queued;
  if (saved) confirmations.set(replyKey(server, session), saved);
  updateFailedCloudReply(server, session, id);
}

export const readCloudRecoveryStatus = (server: ServerId, session: string, id: string, signal?: AbortSignal) =>
  invoke<CloudRecoveryStatus>("cloud_task_recovery_status", { sessionId: session, messageId: id }, server, signal);

export async function checkCloudReply(server: ServerId, session: string, id: string) {
  const status = await readCloudRecoveryStatus(server, session, id);
  const reply = failedCloudReplies(server, session).find((item) => item.id === id);
  if (!reply) return status;
  if (status === "sent") {
    const queued = queuedCloudReplies(server, session).find((item) => item.id === id);
    if (queued) {
      reconcileQueuedCloudReply(server, session, queued, { snapshot: null, queued: null, issues: [] });
      return status;
    }
    const active = readCloudReply(server, session);
    if (active?.id === id && !isCloudReplyInFlight(active.phase)) writeCloudReply(server, session);
    confirmCloudReply(server, session, id, reply);
  } else if (status === "retryable" && reply.phase === "unconfirmed") {
    updateFailedCloudReply(server, session, id, { ...reply, phase: "send_failed", attempted: true, detached: true });
  }
  return status;
}

export function matchesCloudReply(reply: PendingCloudReply, text: string, attachments: Attachment[]) {
  return text === reply.text && attachments.length === reply.attachments.length &&
    attachments.every((attachment, i) => attachment.path === reply.attachments[i].path);
}

export function isCloudReplyInFlight(phase?: CloudReplyPhase) {
  return phase === "waking" || phase === "sending" || phase === "dispatching";
}

async function snapshotAttachment(path: string, owner: ServerId, scope: CloudReplyScope) {
  const snapshotId = crypto.randomUUID();
  // Register before the request so a lost response cannot leave an untracked snapshot.
  localStorage.setItem(snapshotPrefix + snapshotId, JSON.stringify({ ...scope, owner, snapshotId }));
  try {
    return qualify(await invoke<string>("snapshot_cloud_attachment", { path, snapshotId }, owner), owner);
  } catch (error) {
    // An older task server has no snapshot command; the uploaded path is the
    // payload it knows, as before snapshots existed.
    if (!String(error).includes("unknown command")) throw error;
    localStorage.removeItem(snapshotPrefix + snapshotId);
    return qualify(path, owner);
  }
}

/// Bind local bytes before waking. A server-owned source can only be copied once it is awake.
export async function bindCloudReplyAttachments(scope: CloudReplyScope, attachments: Attachment[]) {
  return Promise.all(attachments.map(({ path }) =>
    splitPath(path).server === LOCAL ? snapshotAttachment(path, LOCAL, scope) : null));
}

/// A saved ID without a known attachment payload can only reconcile a server receipt.
export async function finishCloudReplyAttachments(reply: PendingCloudReply, server: ServerId, firstAttempt?: CloudReplyScope) {
  if (!reply.attachments.length) return [];
  if (reply.deliveryAttachments) return reply.deliveryAttachments;
  if (reply.attachmentPayload?.length !== reply.attachments.length) throw new Error("Couldn’t send your message");
  return Promise.all(reply.attachmentPayload.map((snapshot, index) => {
    if (snapshot !== null) return snapshot;
    if (!firstAttempt) throw new Error("Couldn’t send your message");
    const { path } = reply.attachments[index];
    if (splitPath(path).server !== server) throw new Error("This file is on another server.");
    return snapshotAttachment(path, server, firstAttempt);
  }));
}

/// A queued reply on the task server must outlive that server's upload cache too.
export async function bindCloudReplyDelivery(scope: CloudReplyScope, server: ServerId, paths: string[], sources: string[]) {
  return Promise.all(paths.map((path, index) => splitPath(sources[index]).server === server
    ? sources[index]
    : snapshotAttachment(path, server, scope)));
}

/// Keeps an uncertain or failed handoff on the existing retry surface under its original ID.
export function reconcileQueuedCloudReply(server: ServerId, session: string, reply: PendingCloudReply, status: CloudMessageStatus | null, retryable = false) {
  // Cancel can remove the local record while the status read is out.
  if (status?.queued || !queuedCloudReplies(server, session).some((item) => item.id === reply.id)) return false;
  const active = storedCloudReply(server, session);
  // A live send still has to clear its active draft after it saves queue admission.
  if (active?.id === reply.id && isCloudReplyInFlight(active.phase)) return false;
  const delivered = status !== null && !status.uncertain;
  if (!delivered) updateFailedCloudReply(server, session, reply.id, { ...reply, attempted: true, detached: true,
    phase: retryable ? "send_failed" : "unconfirmed" });
  else confirmCloudReply(server, session, reply.id, reply.detached ? reply : undefined);
  if (active?.id === reply.id) writeCloudReply(server, session);
  if (delivered && !storedCloudReply(server, session) && reply.phase === "wake_failed") {
    writeCloudReply(server, session, { ...reply, phase: "sent" });
  }
  updateQueuedCloudReply(server, session, reply.id);
  return true;
}

function connectedCloudQueues(connected: ReadonlySet<ServerId>): [ServerId, string][] {
  const queues: [ServerId, string][] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (!key?.startsWith(replyPrefix) || !key.endsWith(queueSuffix)) continue;
    const [server, session]: [ServerId, string] = JSON.parse(key.slice(replyPrefix.length, -queueSuffix.length));
    if (connected.has(server)) queues.push([server, session]);
  }
  return queues;
}

/// Checks saved queues for connected machines, including tasks the reader has not opened.
export function watchCloudReplyQueues(connected: ReadonlySet<ServerId>, changed: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  const polling = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pollQueue = async (server: ServerId, session: string) => {
    for (const reply of queuedCloudReplies(server, session)) {
      if (signal.aborted) return;
      // An older server answered `queued` itself and will flush it; trust
      // that queue instead of filing a permanent unconfirmed failure here.
      const legacy: CloudMessageStatus = { snapshot: null, queued: null, issues: [] };
      const status = await invoke<CloudMessageStatus | null>("cloud_task_message_status", {
        sessionId: session, messageId: reply.id,
      }, server, signal).catch((e) => String(e).includes("unknown command") ? legacy : undefined);
      const recovery = status === null || status?.uncertain
        ? await readCloudRecoveryStatus(server, session, reply.id, signal).catch(() => "unconfirmed") : undefined;
      if (signal.aborted || status === undefined || recovery === "queued") continue;
      const outcome = recovery === "sent" ? { snapshot: null, queued: null, issues: [] } : status;
      if (reconcileQueuedCloudReply(server, session, reply, outcome, recovery === "retryable")) changed();
    }
  };
  const poll = () => {
    timer = undefined;
    const queues = connectedCloudQueues(connected);
    if (!queues.length) return;
    timer = setTimeout(poll, 2500);
    for (const [server, session] of queues) {
      const key = replyKey(server, session);
      if (polling.has(key)) continue;
      polling.add(key);
      void pollQueue(server, session).finally(() => polling.delete(key));
    }
  };
  const unsubscribe = queueChanged.subscribe(() => {
    if (timer === undefined) poll();
  });
  poll();
  return () => {
    unsubscribe();
    controller.abort();
    clearTimeout(timer);
  };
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
