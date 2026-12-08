import { afterEach, expect, test, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

test("a relaunched composer retries the original Cloud message in its own task", async () => {
  const disk = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, data: string) => disk.set(key, data),
    removeItem: (key: string) => disk.delete(key),
  });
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
