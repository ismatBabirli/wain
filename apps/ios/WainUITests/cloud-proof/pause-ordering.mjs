import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
const attachment = `${root}/late-attachment.png`;
const attachmentBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH+0AAAAASUVORK5CYII=", "base64");
await writeFile(attachment, attachmentBytes);
const token = (await readFile(`${machine}/serve-token`, "utf8")).trim();
async function uploadOrdinaryAttachment() {
  const response = await fetch(`http://127.0.0.1:${47303 + offset}/upload?name=ordinary.txt`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "Ordinary cache entry",
  });
  assert.ok(response.ok);
  return response.text();
}
const phone = await connect("m1", 47303);
const desktop = await connect("m1", 47303);
const owner = await connect("acct", 47301);
try {
  await phone.call("send_msg", args("Hold the current reply", randomUUID()));
  await until(async () => (await observed()).includes("Hold the current reply"));
  const queued = args("Run this queued follow-up", randomUUID());
  assert.equal((await desktop.call("send_msg", queued)).queued.id, queued.messageId);
  assert.equal(await desktop.call("cloud_task_recovery_status", { sessionId, messageId: queued.messageId }), "queued");
  assert.equal((await phone.call("cloud_task_pause", { sessionId, action: "after_reply" })).phase, "scheduled");
  const later = args("Arrived from a second client after scheduling", randomUUID());
  assert.equal((await desktop.call("send_msg", later)).queued.id, later.messageId);
  // A late client can still read its receipt after the owner has persisted a retirement fence.
  const ticket = randomUUID();
  const fence = join(machine, "cloud-retirement.json");
  const refused = args("Must not enter the scheduled queue during retirement", randomUUID());
  await writeFile(fence, JSON.stringify(ticket));
  try {
    await assert.rejects(phone.call("send_msg", refused), /Cloud retirement is in progress/);
    assert.equal((await desktop.call("send_msg", later)).queued.id, later.messageId);
    assert.equal(await phone.call("cloud_task_message_status", { sessionId, messageId: refused.messageId }), null);
  } finally {
    await phone.call("cancel_cloud_retirement", { ticket });
  }
  assert.ok(!(await observed()).includes(refused.prompt));
  const queuedAttachment = { ...args("Retry the queued attachment", randomUUID()), attachmentPaths: [attachment] };
  assert.equal((await phone.call("send_msg", queuedAttachment)).queued.id, queuedAttachment.messageId);
  await writeFile(`${root}/pause-reply-go`, "");
  await until(async () => (await owner.call("cloud_machines", {})).machines.find((m) => m.id === "c1")?.phase === "paused");
  assert.equal((await observed()).trim(), "Hold the current reply");
  assert.equal(await readFile(`${session.cwd}/kept.txt`, "utf8"), "The machine keeps this file.\n");

  const wake = args("A message that wakes the same session", randomUUID());
  await assert.rejects(desktop.call("send_msg", wake), /pausing/);
  assert.equal(await phone.call("cloud_task_message_status", { sessionId, messageId: wake.messageId }), null);
  await owner.call("wake_cloud_machine", { id: "c1" });
  const archive = `${machine}/attachments/${sessionId}`;
  await mkdir(`${machine}/attachments`, { recursive: true });
  await writeFile(archive, "The test blocks the attachment archive until the retry.\n");
  const snapshotId = randomUUID();
  const frozenAttachment = await desktop.call("snapshot_cloud_attachment", { path: attachment, snapshotId });
  const snapshotDir = dirname(dirname(frozenAttachment));
  const ordinaryAttachment = await uploadOrdinaryAttachment();
  const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(snapshotDir, expired, expired);
  await utimes(dirname(ordinaryAttachment), expired, expired);
  await uploadOrdinaryAttachment();
  await assert.rejects(readFile(ordinaryAttachment), { code: "ENOENT" });
  assert.deepEqual(await readFile(frozenAttachment), attachmentBytes);
  const reply = { ...wake, attachmentPaths: [frozenAttachment] };
  await assert.rejects(desktop.call("send_msg", reply), /couldn.t send this message/);
  assert.equal(await phone.call("cloud_task_message_status", { sessionId, messageId: wake.messageId }), null);
  assert.equal(await phone.call("cloud_task_message_status", { sessionId, messageId: queuedAttachment.messageId }), null);
  await until(async () => (await observed()).includes(later.prompt));
  assert.ok(!(await observed()).includes(wake.prompt));
  await rm(archive);
  await writeFile(attachment, Buffer.alloc(attachmentBytes.length, "x"));
  await Promise.all([phone.call("send_msg", reply), desktop.call("send_msg", reply)]);
  await until(async () => {
    const status = await desktop.call("cloud_task_message_status", { sessionId, messageId: wake.messageId });
    return status && !status.queued && !status.uncertain;
  });
  const archivedFiles = await readdir(archive);
  assert.equal(archivedFiles.length, 1);
  assert.deepEqual(await readFile(join(archive, archivedFiles[0])), attachmentBytes);
  await desktop.call("release_cloud_attachments", { snapshotIds: [snapshotId] });
  await uploadOrdinaryAttachment();
  assert.deepEqual(await readFile(frozenAttachment), attachmentBytes);
  await utimes(join(snapshotDir, "released"), expired, expired);
  await uploadOrdinaryAttachment();
  await assert.rejects(readFile(frozenAttachment), { code: "ENOENT" });
  await writeFile(attachment, attachmentBytes);
  await phone.call("send_msg", queuedAttachment);
  phone.close();
  const reconnected = await connect("m1", 47303);
  try {
    assert.ok(await reconnected.call("cloud_task_message_status", { sessionId, messageId: wake.messageId }));
    await reconnected.call("send_msg", reply);
    await until(async () => (await observed()).includes(queuedAttachment.prompt));
    const drained = await reconnected.call("cloud_task_message_status", { sessionId, messageId: queued.messageId });
    assert.equal(drained.queued, null);
    assert.deepEqual((await observed()).trim().split("\n"), [
      "Hold the current reply", queued.prompt, later.prompt, wake.prompt, queuedAttachment.prompt,
    ]);
    const lost = args("The client missed this acknowledgement", randomUUID());
    const receipt = `${machine}/cloud-delivery/${sessionId}/${lost.messageId}`;
    await mkdir(`${receipt}.json.tmp`);
    desktop.withoutReply("send_msg", lost);
    await until(async () => (await observed()).includes(lost.prompt));
    desktop.close();
    await assert.rejects(readFile(receipt), { code: "ENOENT" });
    await reconnected.call("send_msg", args("A separate message after the lost receipt", randomUUID()));
    assert.equal(await readFile(`${receipt}.intent`, "utf8"), "accepted\n");
    await reconnected.call("send_msg", lost);
    const snapshot = await reconnected.call("get_session_by_id", { sessionId });
    assert.equal(snapshot.events.filter((event) => event.id === wake.messageId).length, 1);
    assert.equal(snapshot.events.filter((event) => event.id === lost.messageId).length, 1);
    assert.equal((await observed()).trim().split("\n").filter((line) => line === lost.prompt).length, 1);

    // A fresh process has only the durable intent and the accepted transcript event.
    const restored = `${root}/homes/m1-receipt`;
    const port = 47309;
    await rm(restored, { recursive: true, force: true });
    await mkdir(`${restored}/user`, { recursive: true });
    for (const file of ["serve-token", "sessions", "cloud-delivery"]) {
      await cp(`${machine}/${file}`, `${restored}/${file}`, { recursive: true });
    }
    const intentOnly = args("Prepared before the server restarted", randomUUID());
    await writeFile(`${restored}/cloud-delivery/${sessionId}/${intentOnly.messageId}.intent`, "pending\n");
    const uncertain = args("No evidence that this handoff finished", randomUUID());
    await writeFile(`${restored}/cloud-delivery/${sessionId}/${uncertain.messageId}.intent`, "writing\n");
    const closedProxy = "http://127.0.0.1:1";
    const server = spawn(process.env.WAIN_SERVE, ["--port", String(port + offset)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env, HOME: `${restored}/user`, WAIN_HOME: restored, WAIN_NO_ANALYTICS: "1",
        PATH: `${join(dirname(new URL(import.meta.url).pathname), "fake-agent")}:${process.env.PATH}`,
        WAIN_ACCOUNT_URL: `http://127.0.0.1:${47310 + offset}`,
        HTTPS_PROXY: closedProxy, HTTP_PROXY: closedProxy, ALL_PROXY: closedProxy, NO_PROXY: "127.0.0.1,localhost",
      },
    });
    const exited = once(server, "exit");
    let boot = "";
    server.stdout.on("data", (chunk) => { boot += chunk; });
    server.stderr.on("data", (chunk) => { boot += chunk; });
    try {
      await until(() => boot.includes("wain-serve listening on"));
      const restoredClient = await connect("m1-receipt", port);
      try {
        assert.ok(await restoredClient.call("cloud_task_message_status", { sessionId, messageId: lost.messageId }));
        await restoredClient.call("send_msg", lost);
        assert.equal(await restoredClient.call("cloud_task_message_status", { sessionId, messageId: intentOnly.messageId }), null);
        const recovery = (messageId) => restoredClient.call("cloud_task_recovery_status", { sessionId, messageId });
        assert.equal(await recovery(intentOnly.messageId), "retryable");
        assert.equal(await recovery(uncertain.messageId), "unconfirmed");
        assert.equal(await recovery(randomUUID()), "unconfirmed");
        const beforeCheck = await restoredClient.call("get_session_by_id", { sessionId, turns: 20 });
        assert.equal(beforeCheck.events.some((event) => event.id === intentOnly.messageId), false);
        await restoredClient.call("send_msg", intentOnly);
        await restoredClient.call("send_msg", intentOnly);
        assert.equal(await recovery(intentOnly.messageId), "sent");
        assert.equal((await restoredClient.call("cloud_task_message_status", { sessionId, messageId: uncertain.messageId })).uncertain, true);
        await assert.rejects(restoredClient.call("send_msg", uncertain), /could not confirm/);
        const edit = args("An edited reply is a separate send", randomUUID());
        await restoredClient.call("send_msg", edit);
        await until(async () => {
          const status = await restoredClient.call("cloud_task_message_status", { sessionId, messageId: edit.messageId });
          return status && !status.queued && !status.uncertain;
        });
        const after = await restoredClient.call("get_session_by_id", { sessionId });
        assert.equal(after.events.filter((event) => event.id === lost.messageId).length, 1);
        assert.equal(after.events.filter((event) => event.id === intentOnly.messageId).length, 1);
        assert.equal(after.events.filter((event) => event.id === edit.messageId).length, 1);
        assert.equal(after.events.filter((event) => event.id === uncertain.messageId).length, 0);
        assert.equal((await observed()).trim().split("\n").filter((line) => line === lost.prompt).length, 1);
      } finally {
        restoredClient.close();
      }
    } finally {
      server.kill("SIGTERM");
      await exited;
    }

    await until(async () => (await reconnected.call("get_session_by_id", { sessionId })).status !== "in_progress");
    await reconnected.call("cloud_task_pause", { sessionId, action: "now" });
    await until(async () => (await owner.call("cloud_machines", {})).machines.find((m) => m.id === "c1")?.phase === "paused");
    await owner.call("wake_cloud_machine", { id: "c1" });
    const legacy = args("Legacy send after waking without a device", undefined);
    delete legacy.device;
    await reconnected.call("send_msg", legacy);
    await until(async () => (await observed()).includes(legacy.prompt));
  } finally {
    reconnected.close();
  }
  console.log("Pause preceded queued work. Retirement refused a new queued reply and preserved replay. Wake kept the session and files. Queued attachment retry, prepared intent recovery, durable receipts and legacy wake passed.");
} finally {
  phone.close();
  desktop.close();
  owner.close();
}
