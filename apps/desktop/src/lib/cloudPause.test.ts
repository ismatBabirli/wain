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
    id: followup.id, text: followup.text, phase: "send_failed",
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
  expect(cold.failedCloudReplies("server-a", "session-a")).toEqual([later]);
  expect(cold.reconcileQueuedCloudReply("server-a", "session-a", reply, {
    snapshot: null, queued: null, issues: [],
  })).toBe(true);

  vi.resetModules();
  const restored = await import("./cloudPause");
  expect(restored.readCloudReply("server-a", "session-a")).toBeUndefined();
  expect(restored.queuedCloudReplies("server-a", "session-a")).toEqual([]);
  expect(restored.failedCloudReplies("server-a", "session-a")).toEqual([later]);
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
