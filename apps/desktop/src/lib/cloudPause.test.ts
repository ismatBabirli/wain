import { afterEach, beforeEach, expect, test, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  const disk = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() { return disk.size; },
    key: (index: number) => [...disk.keys()][index] ?? null,
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, data: string) => disk.set(key, data),
    removeItem: (key: string) => disk.delete(key),
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("a relaunched composer retries the original Cloud message in its own task", async () => {
  const { writeCloudReply, updateQueuedCloudReply } = await import("./cloudPause");
  const reply = {
    id: "message-id",
    text: "Check the expired token case",
    attachments: [{ path: "/tmp/test.png", name: "test.png", mimeType: "image/png", size: 72, isImage: true, preview: "data:image/png;base64,test" }],
    phase: "waking" as const,
  };
  writeCloudReply("server-a", "session-a", reply);
  const followup = { ...reply, id: "queued-id", text: "Also check an invalid token" };
  updateQueuedCloudReply("server-a", "session-a", followup.id, followup);

  vi.resetModules();
  const relaunch = await import("./cloudPause");
  expect(relaunch.readCloudReply("server-a", "session-a")).toEqual({
    ...reply, phase: "wake_failed", attachments: [{ ...reply.attachments[0], preview: null }],
  });
  expect(relaunch.readCloudReply("server-b", "session-a")).toBeUndefined();
  expect(relaunch.readCloudReply("server-a", "session-b")).toBeUndefined();
  expect(relaunch.queuedCloudReplies("server-a", "session-a").map((message) => message.id)).toEqual([followup.id]);
  expect(relaunch.queuedCloudReplies("server-b", "session-a")).toEqual([]);
  relaunch.writeCloudReply("server-a", "session-a", { ...reply, phase: "sent" });

  vi.resetModules();
  const afterAcknowledgement = await import("./cloudPause");
  expect(afterAcknowledgement.readCloudReply("server-a", "session-a")).toBeUndefined();
  expect(afterAcknowledgement.queuedCloudReplies("server-a", "session-a")[0]?.text).toBe(followup.text);
  expect(afterAcknowledgement.reconcileQueuedCloudReply("server-a", "session-a", followup, {
    snapshot: null, queued: null, issues: [], uncertain: true,
  })).toBe(true);
  const oldest = afterAcknowledgement.failedCloudReplies("server-a", "session-a")[0];
  expect(oldest).toMatchObject({
    id: followup.id, text: followup.text, phase: "unconfirmed",
  });
  expect(afterAcknowledgement.matchesCloudReply(oldest, "The edited prompt", oldest.attachments)).toBe(false);
  expect(afterAcknowledgement.matchesCloudReply(oldest, oldest.text, [])).toBe(false);
  expect(afterAcknowledgement.matchesCloudReply(oldest, oldest.text, oldest.attachments)).toBe(true);
  expect(afterAcknowledgement.queuedCloudReplies("server-a", "session-a")).toEqual([]);

  const later = { ...followup, id: "later-id", text: "The next queued reply" };
  afterAcknowledgement.updateQueuedCloudReply("server-a", "session-a", later.id, later);
  expect(afterAcknowledgement.reconcileQueuedCloudReply("server-a", "session-a", later, null)).toBe(true);
  expect(afterAcknowledgement.failedCloudReplies("server-a", "session-a").map((draft) => draft.id)).toEqual([followup.id, later.id]);
  afterAcknowledgement.updateFailedCloudReply("server-a", "session-a", followup.id);
  expect(afterAcknowledgement.failedCloudReplies("server-a", "session-a")[0]?.id).toBe(later.id);
});

test("an attachment reply uses its stored snapshot even with an empty upload cache", async () => {
  const first = await import("./cloudPause");
  const reply = {
    id: "attachment-reply",
    text: "Use the originally attached evidence",
    attachments: [{ path: "/tmp/evidence.txt", name: "evidence.txt", mimeType: null, size: 6, isImage: false, preview: null }],
    attachmentPayload: ["/private/wain/attachments/uploads/snapshot-id/evidence.txt"],
    phase: "sending" as const,
  };
  first.writeCloudReply("server-a", "session-a", reply);

  vi.resetModules();
  const cold = await import("./cloudPause");
  const saved = cold.readCloudReply("server-a", "session-a")!;
  expect(saved.id).toBe(reply.id);
  expect(cold.hasCloudReplyPayload(saved)).toBe(true);
  expect(cold.hasCloudReplyPayload({ ...saved, attachmentPayload: undefined })).toBeFalsy();
  expect(cold.hasCloudReplyPayload({ ...saved, attachmentPayload: [null] })).toBe(false);
  expect(await cold.finishCloudReplyAttachments(saved, "server-a")).toEqual(reply.attachmentPayload);
  await expect(cold.finishCloudReplyAttachments({ ...saved, attachmentPayload: undefined }, "server-a")).rejects.toThrow("Couldn’t send your message");
  await expect(cold.finishCloudReplyAttachments({ ...saved, attachmentPayload: [null] }, "server-a")).rejects.toThrow("Couldn’t send your message");
  expect(cold.failedCloudReplies("server-a", "session-a")[0]).toEqual(saved);
});

test("a confirmed queue admission clears the duplicate recovery left by a restart", async () => {
  const first = await import("./cloudPause");
  const reply = { id: "accepted", text: "Already accepted", attachments: [], phase: "send_failed" as const };
  const later = { ...reply, id: "later", text: "Still needs retry" };
  first.updateFailedCloudReply("server-a", "session-a", reply.id, reply);
  first.updateFailedCloudReply("server-a", "session-a", later.id, later);
  first.writeCloudReply("server-a", "session-a", { ...reply, phase: "sending" });
  first.updateQueuedCloudReply("server-a", "session-a", reply.id, reply);

  vi.resetModules();
  const cold = await import("./cloudPause");
  expect(cold.failedCloudReplies("server-a", "session-a")).toEqual([{ ...later, detached: true }]);
  expect(cold.reconcileQueuedCloudReply("server-a", "session-a", reply, {
    snapshot: null, queued: null, issues: [],
  })).toBe(true);

  vi.resetModules();
  const restored = await import("./cloudPause");
  expect(restored.readCloudReply("server-a", "session-a")).toBeUndefined();
  expect(restored.queuedCloudReplies("server-a", "session-a")).toEqual([]);
  expect(restored.failedCloudReplies("server-a", "session-a")).toEqual([{ ...later, detached: true }]);
});

test("release follows durable draft and queue references on both attachment owners", async () => {
  const first = await import("./cloudPause");
  const transport = await import("./transport");
  const rpc = vi.spyOn(transport, "invoke").mockImplementation(
    async (cmd, args) => cmd === "snapshot_cloud_attachment" ? `/snapshots/${args?.snapshotId}/evidence.txt` as never : undefined as never,
  );
  const scope = { server: "machine", session: "task", replyId: "pending" };
  const attachments = [{ path: "/tmp/evidence.txt", name: "evidence.txt", mimeType: null, size: 6, isImage: false, preview: null }];
  const reply = { id: scope.replyId, text: "Use the saved bytes", attachments, phase: "sending" as const };
  first.writeCloudReply(scope.server, scope.session, reply);
  const sources = await first.bindCloudReplyAttachments(scope, attachments);
  const deliveryAttachments = await first.bindCloudReplyDelivery(scope, scope.server, ["/uploaded/evidence.txt"], [sources[0]!]);
  const queued = { ...reply, attachmentPayload: sources, deliveryAttachments };
  first.updateQueuedCloudReply(scope.server, scope.session, reply.id, queued);
  first.writeCloudReply(scope.server, scope.session);
  const unrelated = { ...scope, session: "other-task", replyId: "other-reply" };
  first.writeCloudReply(unrelated.server, unrelated.session, { ...reply, id: unrelated.replyId });
  await first.bindCloudReplyAttachments(unrelated, attachments);
  const [localId, remoteId, otherId] = rpc.mock.calls.map(([, args]) => args?.snapshotId);

  first.discardCloudReplies(unrelated.server, unrelated.session);
  await vi.waitFor(() => expect(rpc).toHaveBeenLastCalledWith("release_cloud_attachments", { snapshotIds: [otherId] }, transport.LOCAL));
  rpc.mockClear();

  vi.resetModules();
  const cold = await import("./cloudPause");
  const coldTransport = await import("./transport");
  let remoteConnected = false;
  const release = vi.spyOn(coldTransport, "invoke").mockImplementation(async (_cmd, _args, owner) => {
    if (owner === scope.server && !remoteConnected) throw new Error("Disconnected");
    return undefined as never;
  });
  cold.scheduleCloudAttachmentReclaim();
  await Promise.resolve();
  expect(release).not.toHaveBeenCalled();

  cold.reconcileQueuedCloudReply(scope.server, scope.session, queued, { snapshot: null, queued: null, issues: [], uncertain: true });
  await Promise.resolve();
  expect(release).not.toHaveBeenCalled();
  cold.updateFailedCloudReply(scope.server, scope.session, reply.id);
  await vi.waitFor(() => {
    expect(release).toHaveBeenCalledWith("release_cloud_attachments", { snapshotIds: [localId] }, transport.LOCAL);
    expect(release).toHaveBeenCalledWith("release_cloud_attachments", { snapshotIds: [remoteId] }, scope.server);
  });
  release.mockClear();
  remoteConnected = true;
  cold.scheduleCloudAttachmentReclaim();
  await vi.waitFor(() => expect(release).toHaveBeenCalledExactlyOnceWith("release_cloud_attachments", { snapshotIds: [remoteId] }, scope.server));
});

test("a cold background poll reconciles connected queues in order and releases only confirmed copies", async () => {
  const first = await import("./cloudPause");
  const transport = await import("./transport");
  const attachments = [{ path: "/tmp/draft.txt", name: "draft.txt", mimeType: null, size: 12, isImage: false, preview: null }];
  const capture = vi.spyOn(transport, "invoke").mockImplementation(
    async (_cmd, args) => `/snapshots/${args?.snapshotId}/draft.txt` as never,
  );
  const storeQueued = async (server: string, session: string, id: string) => {
    const scope = { server, session, replyId: id };
    const draft = { id, text: id, attachments, phase: "sending" as const };
    first.writeCloudReply(server, session, draft);
    const attachmentPayload = await first.bindCloudReplyAttachments(scope, attachments);
    const deliveryAttachments = await first.bindCloudReplyDelivery(scope, server, ["/uploaded/draft.txt"], [attachmentPayload[0]!]);
    const queued = { ...draft, attachmentPayload, deliveryAttachments };
    first.updateQueuedCloudReply(server, session, id, queued);
    first.writeCloudReply(server, session);
    return queued;
  };
  await storeQueued("machine", "background-task", "first");
  const uncertain = await storeQueued("machine", "background-task", "second");
  const offline = await storeQueued("offline", "another-task", "third");
  const [localId, remoteId] = capture.mock.calls.map(([, args]) => args?.snapshotId);

  vi.resetModules();
  const cold = await import("./cloudPause");
  const coldTransport = await import("./transport");
  const delivered = { snapshot: null, queued: null, issues: [] };
  let confirmFirst!: (status: typeof delivered) => void;
  const confirmation = new Promise<typeof delivered>((resolve) => { confirmFirst = resolve; });
  const rpc = vi.spyOn(coldTransport, "invoke").mockImplementation(async (cmd, args) => {
    if (cmd !== "cloud_task_message_status") return undefined as never;
    return (args?.messageId === "first" ? await confirmation : { ...delivered, uncertain: true }) as never;
  });
  const stop = cold.watchCloudReplyQueues(new Set(["machine"]), vi.fn());
  try {
    expect(rpc.mock.calls.map(([cmd, args, owner]) => [cmd, args, owner])).toEqual([
      ["cloud_task_message_status", { sessionId: "background-task", messageId: "first" }, "machine"],
    ]);
    expect(cold.queuedCloudReplies("machine", "background-task").map((reply) => reply.id)).toEqual(["first", "second"]);
    confirmFirst(delivered);
    await vi.waitFor(() => {
      expect(cold.failedCloudReplies("machine", "background-task")).toEqual([
        { ...uncertain, phase: "unconfirmed", attempted: true, detached: true },
      ]);
      expect(rpc.mock.calls.filter(([cmd]) => cmd === "release_cloud_attachments")).toEqual([
        ["release_cloud_attachments", { snapshotIds: [localId] }, "local"],
        ["release_cloud_attachments", { snapshotIds: [remoteId] }, "machine"],
      ]);
    });
    expect(cold.queuedCloudReplies("offline", "another-task")).toEqual([offline]);
    expect(rpc.mock.calls.filter(([cmd]) => cmd === "cloud_task_message_status").map(([, args]) => args?.messageId)).toEqual(["first", "second"]);
  } finally {
    stop();
  }
});

test("queue status waits for the live send to clear its active draft", async () => {
  const cloud = await import("./cloudPause");
  const reply = {
    id: "reply", text: "Keep this until the handoff", attachments: [], phase: "dispatching" as const,
  };
  cloud.writeCloudReply("machine", "task", reply);
  cloud.updateQueuedCloudReply("machine", "task", reply.id, reply);
  expect(cloud.reconcileQueuedCloudReply("machine", "task", reply, null)).toBe(false);
  expect(cloud.queuedCloudReplies("machine", "task")).toEqual([reply]);

  cloud.writeCloudReply("machine", "task");
  expect(cloud.reconcileQueuedCloudReply("machine", "task", reply, null)).toBe(true);
  expect(cloud.failedCloudReplies("machine", "task")).toEqual([
    { ...reply, phase: "unconfirmed", attempted: true, detached: true },
  ]);
});

test("status checks preserve ordered payloads and confirm only the matching saved reply", async () => {
  const cloud = await import("./cloudPause");
  const transport = await import("./transport");
  const rpc = vi.spyOn(transport, "invoke");
  rpc.mockResolvedValueOnce("unconfirmed" as never).mockResolvedValueOnce("retryable" as never).mockResolvedValueOnce("sent" as never);
  const reply = { id: "first", createdAt: 1, text: "Original words", attachments: [], phase: "unconfirmed" as const };
  const later = { ...reply, id: "second", createdAt: 2, text: "Keep this reply" };
  cloud.updateFailedCloudReply("machine", "task", later.id, later);
  cloud.updateFailedCloudReply("machine", "task", reply.id, reply);
  expect(cloud.failedCloudReplies("machine", "task").map(({ id }) => id)).toEqual([reply.id, later.id]);
  expect(await cloud.checkCloudReply("machine", "task", reply.id)).toBe("unconfirmed");
  expect(cloud.failedCloudReplies("machine", "task")[0]).toMatchObject(reply);
  expect(await cloud.checkCloudReply("machine", "task", reply.id)).toBe("retryable");
  expect(cloud.failedCloudReplies("machine", "task")[0]).toMatchObject({ ...reply, phase: "send_failed", attempted: true });
  expect(await cloud.checkCloudReply("machine", "task", reply.id)).toBe("sent");
  expect(cloud.failedCloudReplies("machine", "task")).toEqual([{ ...later, detached: true }]);
  expect(cloud.cloudReplyConfirmation("machine", "task")?.id).toBe(reply.id);
  expect(rpc.mock.calls).toEqual(Array.from({ length: 3 }, () => [
    "cloud_task_recovery_status", { sessionId: "task", messageId: reply.id }, "machine", undefined,
  ]));
});

test("retry queue admission preserves the saved item until matching confirmation", async () => {
  const cloud = await import("./cloudPause");
  const reply = { id: "original", text: "Keep until handoff", attachments: [], phase: "send_failed" as const };
  cloud.updateFailedCloudReply("machine", "task", reply.id, reply);
  cloud.updateQueuedCloudReply("machine", "task", reply.id, { ...reply, detached: true });
  expect(cloud.failedCloudReplies("machine", "task")).toEqual([{ ...reply, phase: "unconfirmed", detached: true }]);
  const transport = await import("./transport");
  vi.spyOn(transport, "invoke").mockResolvedValue("sent" as never);
  await cloud.checkCloudReply("machine", "task", reply.id);
  expect(cloud.failedCloudReplies("machine", "task")).toEqual([]);
  expect(cloud.queuedCloudReplies("machine", "task")).toEqual([]);
});

test("a stalled status read cannot block later polls for another connected task", async () => {
  vi.useFakeTimers();
  const cloud = await import("./cloudPause");
  const transport = await import("./transport");
  const reply = { id: "reply", text: "Keep this until the handoff", attachments: [], phase: "sending" as const };
  const delivered = { snapshot: null, queued: null, issues: [] };
  let finishSlow!: (status: typeof delivered) => void;
  const slow = new Promise<typeof delivered>((resolve) => { finishSlow = resolve; });
  let otherReads = 0;
  const rpc = vi.spyOn(transport, "invoke").mockImplementation(async (_cmd, _args, owner) => {
    if (owner === "slow") return await slow as never;
    if (++otherReads === 1) throw new Error("Connection dropped");
    return delivered as never;
  });
  cloud.updateQueuedCloudReply("slow", "task", reply.id, reply);
  cloud.updateQueuedCloudReply("ready", "task", reply.id, reply);
  const stop = cloud.watchCloudReplyQueues(new Set(["slow", "ready"]), vi.fn());
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(cloud.queuedCloudReplies("ready", "task")).toEqual([reply]);
    await vi.advanceTimersByTimeAsync(2500);
    expect(cloud.queuedCloudReplies("ready", "task")).toEqual([]);
    expect(rpc.mock.calls.filter(([, , owner]) => owner === "slow")).toHaveLength(1);
  } finally {
    stop();
    finishSlow(delivered);
    await Promise.resolve();
    vi.useRealTimers();
  }
});

test("reconnect remembers a follow-up pass when a release is still in flight", async () => {
  const cloud = await import("./cloudPause");
  const transport = await import("./transport");
  let rejectRelease!: (error: Error) => void;
  const inFlight = new Promise<never>((_, reject) => { rejectRelease = reject; });
  const rpc = vi.spyOn(transport, "invoke")
    .mockResolvedValueOnce("/snapshot/pending.txt")
    .mockReturnValueOnce(inFlight)
    .mockResolvedValueOnce(undefined);
  const scope = { server: "machine", session: "task", replyId: "pending" };
  cloud.writeCloudReply(scope.server, scope.session, { id: scope.replyId, text: "Pending", attachments: [], phase: "sending" });
  await cloud.bindCloudReplyDelivery(scope, scope.server, ["/upload/pending.txt"], ["/local/pending.txt"]);
  const snapshotId = rpc.mock.calls[0][1]?.snapshotId;
  rpc.mockClear();

  cloud.discardCloudReplies(scope.server, scope.session);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledExactlyOnceWith("release_cloud_attachments", { snapshotIds: [snapshotId] }, scope.server));
  cloud.scheduleCloudAttachmentReclaim();
  await Promise.resolve();
  expect(rpc).toHaveBeenCalledTimes(1);

  rejectRelease(new Error("The previous connection closed"));
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2));
  expect(rpc).toHaveBeenLastCalledWith("release_cloud_attachments", { snapshotIds: [snapshotId] }, scope.server);
  expect(localStorage.length).toBe(0);
});

test("an older task server without snapshots falls back to the uploaded path", async () => {
  const cloud = await import("./cloudPause");
  const transport = await import("./transport");
  vi.spyOn(transport, "invoke").mockImplementation(async (cmd) => {
    if (cmd === "snapshot_cloud_attachment") throw new Error("unknown command snapshot_cloud_attachment");
    return undefined as never;
  });
  const scope = { server: "machine", session: "task", replyId: "pending" };
  const paths = await cloud.bindCloudReplyDelivery(scope, scope.server, ["/uploaded/evidence.txt"], ["/local/evidence.txt"]);
  expect(paths).toEqual(["wain://machine/uploaded/evidence.txt"]);
  expect(localStorage.length).toBe(0);
});

test("an edited composer send resolves the ordinary failure it replaces", async () => {
  const cloud = await import("./cloudPause");
  const base = {
    id: "failed-1", text: "Fix the typo", attachments: [], phase: "send_failed" as const, createdAt: 1,
  };
  cloud.updateFailedCloudReply("machine", "task", base.id, { ...base, attempted: false });
  expect(cloud.ordinaryCloudFailure(cloud.failedCloudReplies("machine", "task"))?.id).toBe(base.id);
  cloud.resolveReplacedCloudFailure("machine", "task", { ...base, attempted: false });
  expect(cloud.failedCloudReplies("machine", "task")).toEqual([]);

  cloud.updateFailedCloudReply("machine", "task", base.id, { ...base, attempted: true });
  cloud.resolveReplacedCloudFailure("machine", "task", { ...base, attempted: true });
  const kept = cloud.failedCloudReplies("machine", "task");
  expect(kept).toEqual([{ ...base, attempted: true, detached: true }]);
  expect(cloud.ordinaryCloudFailure(kept)).toBeUndefined();
});

test("an older server's queue poll drops the entry as delivered, not unconfirmed", async () => {
  vi.useFakeTimers();
  const cloud = await import("./cloudPause");
  const transport = await import("./transport");
  vi.spyOn(transport, "invoke").mockImplementation(async () => {
    throw new Error("unknown command cloud_task_message_status");
  });
  const reply = { id: "reply", text: "Held on an older server", attachments: [], phase: "sending" as const };
  cloud.updateQueuedCloudReply("machine", "task", reply.id, reply);
  const stop = cloud.watchCloudReplyQueues(new Set(["machine"]), vi.fn());
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(cloud.queuedCloudReplies("machine", "task")).toEqual([]);
    expect(cloud.failedCloudReplies("machine", "task")).toEqual([]);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

test("an older server without receipt commands clears its queued reply as delivered", async () => {
  const cloud = await import("./cloudPause");
  const transport = await import("./transport");
  vi.spyOn(transport, "invoke").mockImplementation(async (cmd) => {
    throw new Error(`unknown command ${cmd}`);
  });
  const reply = { id: "reply", text: "Held by the older queue", attachments: [], phase: "sending" as const };
  cloud.updateQueuedCloudReply("machine", "task", reply.id, reply);
  const stop = cloud.watchCloudReplyQueues(new Set(["machine"]), vi.fn());
  try {
    await vi.waitFor(() => expect(cloud.queuedCloudReplies("machine", "task")).toEqual([]));
    expect(cloud.failedCloudReplies("machine", "task")).toEqual([]);
  } finally {
    stop();
  }
});
