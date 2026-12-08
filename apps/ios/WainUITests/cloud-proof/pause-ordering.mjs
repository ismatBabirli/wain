import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";

const root = process.env.WAIN_PROOF;
const offset = Number(process.env.WAIN_PROOF_OFFSET ?? 0);
const machine = `${root}/homes/m1`;
const [session] = JSON.parse(await readFile(`${machine}/sessions/index.json`, "utf8"));
const sessionId = session.sessionId;

async function connect(home, port) {
  const token = (await readFile(`${root}/homes/${home}/serve-token`, "utf8")).trim();
  const socket = new WebSocket(`ws://127.0.0.1:${port + offset}`);
  let next = 0;
  let admitted;
  const hello = new Promise((resolve) => { admitted = resolve; });
  const pending = new Map();
  socket.addEventListener("open", () => socket.send(JSON.stringify({ v: 1, token })));
  socket.addEventListener("message", ({ data }) => {
    const frame = JSON.parse(data);
    if (!("id" in frame)) {
      if ("event" in frame) return;
      admitted(frame);
    } else {
      const call = pending.get(frame.id);
      if (!call) return;
      pending.delete(frame.id);
      if ("err" in frame) call.reject(new Error(String(frame.err)));
      else call.resolve(frame.ok);
    }
  });
  const admission = await Promise.race([hello, wait(5000, { err: "timed out" }, { ref: false })]);
  assert.ok(!("err" in admission), JSON.stringify(admission));
  return {
    close: () => socket.close(),
    withoutReply(cmd, args) { socket.send(JSON.stringify({ id: ++next, cmd, args })); },
    call(cmd, args) {
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(cmd + " timed out")), 10_000);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timeout); resolve(value); },
          reject: (error) => { clearTimeout(timeout); reject(error); },
        });
        socket.send(JSON.stringify({ id, cmd, args }));
      });
    },
  };
}

async function until(check) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return;
    await wait(125);
  }
  assert.fail("The expected state did not arrive.");
}

const observed = () => readFile(`${root}/pause-prompts.txt`, "utf8").catch(() => "");
const args = (prompt, messageId) => ({
  sessionId, prompt, messageId, harness: "claude_code", model: "opus", effort: "high",
  permissionMode: "auto", fast: false, cwd: session.cwd, useWorktree: false, isNewSession: false,
  attachmentPaths: [], device: "iphone",
});
const phone = await connect("m1", 47303);
const desktop = await connect("m1", 47303);
const owner = await connect("acct", 47301);
try {
  await phone.call("send_msg", args("Hold the current reply", randomUUID()));
  await until(async () => (await observed()).includes("Hold the current reply"));
  const queued = args("Run this queued follow-up", randomUUID());
  assert.equal((await desktop.call("send_msg", queued)).queued.id, queued.messageId);
  assert.equal((await phone.call("cloud_task_pause", { sessionId, action: "after_reply" })).phase, "scheduled");
  const later = args("Arrived from a second client after scheduling", randomUUID());
  assert.equal((await desktop.call("send_msg", later)).queued.id, later.messageId);
  await writeFile(`${root}/pause-reply-go`, "");
  await until(async () => (await owner.call("cloud_machines", {})).machines.find((m) => m.id === "c1")?.phase === "paused");
  assert.equal((await observed()).trim(), "Hold the current reply");
  assert.equal(await readFile(`${session.cwd}/kept.txt`, "utf8"), "The machine keeps this file.\n");

  const wake = args("A message that wakes the same session", randomUUID());
  await assert.rejects(desktop.call("send_msg", wake), /pausing/);
  assert.equal(await phone.call("cloud_task_message_status", { sessionId, messageId: wake.messageId }), null);
  await owner.call("wake_cloud_machine", { id: "c1" });
  await Promise.all([phone.call("send_msg", wake), desktop.call("send_msg", wake)]);
  phone.close();
  const reconnected = await connect("m1", 47303);
  try {
    assert.ok(await reconnected.call("cloud_task_message_status", { sessionId, messageId: wake.messageId }));
    await reconnected.call("send_msg", wake);
    await until(async () => (await observed()).includes(wake.prompt));
    assert.deepEqual((await observed()).trim().split("\n"), [
      "Hold the current reply", queued.prompt, later.prompt, wake.prompt,
    ]);
    const lost = args("The client missed this acknowledgement", randomUUID());
    desktop.withoutReply("send_msg", lost);
    await until(async () => (await observed()).includes(lost.prompt));
    desktop.close();
    await reconnected.call("send_msg", lost);
    const snapshot = await reconnected.call("get_session_by_id", { sessionId });
    assert.equal(snapshot.events.filter((event) => event.id === wake.messageId).length, 1);
    assert.equal(snapshot.events.filter((event) => event.id === lost.messageId).length, 1);
    assert.equal((await observed()).trim().split("\n").filter((line) => line === lost.prompt).length, 1);
  } finally {
    reconnected.close();
  }
  console.log("Scheduled pause preceded both queued sends. Wake kept the session and files. Retry delivered once.");
} finally {
  phone.close();
  desktop.close();
  owner.close();
}
