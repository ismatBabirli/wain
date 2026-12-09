import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { instaboxProvider } from "../src/lib/cloud/instabox.ts";
import { openInstabox } from "./fake-instabox.mjs";

/// What is Instabox's alone; the shared contract runs in cloud-provider.test.mjs.

const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const FILES = [
  { path: ".wain/serve-token", content: "t" },
  { path: ".wain/cloud.json", content: '{"url":"https://x/api/cloud"}' },
];

describe("instabox", () => {
  let h;
  before(async () => (h = await openInstabox({ instaboxProvider, plan: PLAN })));
  after(() => h?.close());
  const callsTo = (method, path) => h.box.calls.filter((c) => c.method === method && c.path === path);

  let made;
  test("a create starts from the saved image by name, then writes its files and publishes the port", async () => {
    made = await h.provider.create(FILES, undefined, { spec: { vcpus: 4, memMiB: 8192 } });
    const [create] = callsTo("POST", "/v1/machines");
    const image = [...h.box.snapshots.values()].find((s) => s.name === PLAN.image);
    assert.deepEqual(create.body, {
      snapshotId: image.id,
      vcpus: 4,
      memMiB: 8192,
      metadata: { wain: "cloud" },
      failFast: true,
      autoSuspendAfterSeconds: 900,
    });
    assert.equal(made.url, null, "no url before the port is published");
    await h.settle();
    const box = h.box.machines.get(made.id);
    assert.deepEqual(Object.fromEntries(box.files), {
      ...Object.fromEntries(FILES.map((f) => [f.path, f.content])),
      ".wain/cloud-machine": made.id,
    });
    assert.ok(callsTo("POST", `/v1/machines/${made.id}/exec`).every((c) => c.body.noHistory), "file contents stay out of exec history");
    assert.deepEqual(callsTo("POST", `/v1/machines/${made.id}/ports`).map((c) => c.body), [{ port: 7417, access: "public", name: "wain-serve" }]);
    assert.equal((await h.provider.get(made.id)).url, `wss://7417-${box.name}.instabox.test`);
  });

  test("every change carries a fresh Idempotency-Key", async () => {
    const changes = h.box.calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/exec") && !c.path.endsWith("/ports"));
    const keys = changes.map((c) => c.headers["idempotency-key"]);
    assert.ok(keys.length && keys.every(Boolean));
    assert.equal(new Set(keys).size, keys.length);
  });

  test("a restarted restore publishes the endpoint on its recorded machine without creating another", async () => {
    const interrupted = instaboxProvider({ apiKey: "ibk_test", apiUrl: h.box.url, plan: PLAN, background: () => {} });
    const request = crypto.randomUUID();
    const tag = request.replaceAll("-", "").slice(0, 24);
    const creates = callsTo("POST", "/v1/machines").length;
    const original = await interrupted.create(FILES, tag, { restore: { request } });
    assert.equal(callsTo("POST", "/v1/machines").at(-1).headers["idempotency-key"], `${request}-create`);
    h.setState(original.id, "running");
    assert.equal((await h.provider.get(original.id)).url, null);
    await assert.rejects(h.provider.create(FILES, tag, { restore: { request, providerId: made.id } }), { code: "restore_unverified" });
    const resumed = await h.provider.create(FILES, tag, { restore: { request, providerId: original.id } });
    assert.equal(resumed.id, original.id);
    await h.settle();
    const current = await h.provider.get(original.id);
    assert.equal(current.url, `wss://7417-${h.box.machines.get(original.id).name}.instabox.test`);
    assert.equal(h.box.machines.get(original.id).files.get(".wain/cloud-machine"), original.id);
    assert.equal(callsTo("POST", "/v1/machines").length, creates + 1);
    assert.equal(callsTo("POST", `/v1/machines/${original.id}/ports`).length, 1);
  });

  test("get never asks about a name or another shape, nor answers a machine made for anything else", async () => {
    const before = h.box.calls.length;
    assert.equal(await h.provider.get(h.box.machines.get(made.id).name), null);
    assert.equal(h.box.calls.length, before);
    const other = await h.provider.create([]);
    await h.settle();
    h.box.machines.get(other.id).metadata = { mine: "yes" };
    assert.equal(await h.provider.get(other.id), null);
    assert.deepEqual(await h.provider.lookup(other.id), { kind: "unverified" });
    assert.ok(!(await h.provider.list()).some((m) => m.id === other.id));
    h.box.machines.get(other.id).state = "deleting";
    assert.deepEqual(await h.provider.lookup(other.id), { kind: "unverified" });
    h.box.machines.get(other.id).state = "deleted";
    assert.deepEqual(await h.provider.lookup(other.id), { kind: "absent" });
    h.box.machines.delete(other.id);
    assert.deepEqual(await h.provider.lookup(other.id), { kind: "absent" });
  });

  test("keepAwake renews one lease for the idle period", async () => {
    const m = await h.provider.get(made.id);
    await h.provider.keepAwake(m);
    await h.provider.keepAwake(m);
    assert.deepEqual(callsTo("PUT", `/v1/machines/${made.id}/activity-leases/wain-busy`).map((c) => c.body), [{ ttlSeconds: 900 }, { ttlSeconds: 900 }]);
    assert.equal(h.box.machines.get(made.id).leases.size, 1);
  });

  test("pause suspends, a second pause asks nothing, resume starts", async () => {
    const paused = await h.provider.pause(await h.provider.get(made.id));
    assert.equal(paused.state, "stopping");
    await h.provider.pause(paused);
    assert.equal(callsTo("POST", `/v1/machines/${made.id}/suspend`).length, 1);
    h.box.machines.get(made.id).state = "suspended";
    const stopped = await h.provider.get(made.id);
    const key = crypto.randomUUID();
    const resumed = await h.provider.resume(stopped, key);
    const replay = await h.provider.resume(stopped, key);
    assert.equal(resumed.state, "starting");
    assert.equal(replay.startOperation, resumed.startOperation);
    assert.deepEqual(callsTo("POST", `/v1/machines/${made.id}/start`).map((c) => c.headers["idempotency-key"]), [key, key]);
    assert.equal(await h.provider.startStatus(resumed, resumed.startOperation), "pending");
    assert.equal(h.box.machines.get(made.id).state, "resuming");
    const operation = await fetch(`${h.box.url}/v1/operations/${resumed.startOperation}?wait=1s`, {
      headers: { "X-API-Key": "ibk_test" },
    }).then((response) => response.json());
    const machine = h.box.machines.get(made.id);
    for (const state of ["suspended", "error"]) {
      machine.state = state;
      machine.updatedAt = new Date(Date.parse(operation.updatedAt) - 1000).toISOString();
      assert.equal(await h.provider.startStatus(await h.provider.get(made.id), resumed.startOperation), "succeeded");
      machine.updatedAt = new Date(Date.parse(operation.updatedAt) + 1000).toISOString();
      assert.equal(await h.provider.startStatus(await h.provider.get(made.id), resumed.startOperation), "inactive_after_start");
    }
  });

  test("a delete names the machine in its confirm header", async () => {
    const m = await h.provider.create(FILES, "nonce-9");
    await h.settle();
    await h.provider.delete(m);
    const [del] = callsTo("DELETE", `/v1/machines/${m.id}`);
    assert.equal(del.headers["x-confirm-delete"], m.id);
  });

  test("a refused call is a ProviderError carrying Instabox's code", async () => {
    h.setState(made.id, "running");
    await assert.rejects(h.provider.snapshot(await h.provider.get(made.id), "sn_taken"), { status: 400, code: "bad_request" });
    h.box.dropNext();
    await assert.rejects(h.provider.list(), { status: 502, code: "instabox_unreachable" });
  });

  test("sizes are the workspace's allowedSpecs", async () => {
    assert.deepEqual(await h.provider.sizes(), [
      { vcpus: 2, memMiB: 4096 },
      { vcpus: 4, memMiB: 8192 },
      { vcpus: 8, memMiB: 16384 },
    ]);
  });

  test("a size the image is locked to is named at create; another is made stopped, resized, then started", async () => {
    const locked = h.box.addSnapshot("locked-image", { vcpus: 4, memMiB: 8192 });
    const same = await h.provider.create(FILES, undefined, { image: "locked-image", spec: { vcpus: 4, memMiB: 8192 } });
    const big = await h.provider.create(FILES, undefined, { image: "locked-image", spec: { vcpus: 8, memMiB: 16384 } });
    const creates = callsTo("POST", "/v1/machines").slice(-2).map((c) => c.body);
    assert.deepEqual(creates[0], { snapshotId: locked.id, vcpus: 4, memMiB: 8192, metadata: { wain: "cloud" }, failFast: true, autoSuspendAfterSeconds: 900 });
    assert.deepEqual(creates[1], { snapshotId: locked.id, desiredState: "stopped", metadata: { wain: "cloud" }, failFast: true, autoSuspendAfterSeconds: 900 });
    await h.settle();
    assert.deepEqual(callsTo("PATCH", `/v1/machines/${big.id}`)[0].body, { vcpus: 8, memMiB: 16384 });
    assert.equal(callsTo("POST", `/v1/machines/${big.id}/start`).length, 1);
    assert.equal(callsTo("POST", `/v1/machines/${same.id}/start`).length, 0);
    const box = h.box.machines.get(big.id);
    assert.deepEqual(box.spec, { vcpus: 8, memMiB: 16384 });
    assert.equal(box.state, "running");
    assert.equal(box.files.get(".wain/cloud-machine"), big.id, "credentials are marked once it runs at its size");
  });

  test("a disk grows in place", async () => {
    const m = await h.provider.create(FILES);
    await h.settle();
    await h.provider.resizeDisk(await h.provider.get(m.id), 30);
    assert.equal(h.box.machines.get(m.id).diskGiB, 30);
  });

  test("a bot's machine changes size by one restart, running or suspended; a stopped one is resized, then started", async () => {
    const m = await h.provider.create(FILES, undefined, { spec: { vcpus: 4, memMiB: 8192 } });
    await h.settle();
    const resized = await h.provider.resize(await h.provider.get(m.id), { vcpus: 8, memMiB: 16384 });
    assert.equal(resized.state, "starting");
    assert.deepEqual(callsTo("PATCH", `/v1/machines/${m.id}`).at(-1).body, { vcpus: 8, memMiB: 16384, apply: "restart" });
    assert.deepEqual(h.box.machines.get(m.id).spec, { vcpus: 8, memMiB: 16384 });
    h.box.machines.get(m.id).state = "suspended";
    await h.provider.resize({ ...(await h.provider.get(m.id)), state: "stopped" }, { vcpus: 2, memMiB: 4096 });
    assert.deepEqual(callsTo("PATCH", `/v1/machines/${m.id}`).at(-1).body, { vcpus: 2, memMiB: 4096, apply: "restart" });
    h.box.machines.get(m.id).state = "stopped";
    await h.provider.resize({ ...(await h.provider.get(m.id)), state: "stopped" }, { vcpus: 4, memMiB: 8192 });
    assert.deepEqual(callsTo("PATCH", `/v1/machines/${m.id}`).at(-1).body, { vcpus: 4, memMiB: 8192 });
    assert.equal(callsTo("POST", `/v1/machines/${m.id}/start`).length, 1);
  });

  test("a task's snapshot is restored from by name, and deleted by name", async () => {
    const m = await h.provider.create(FILES);
    await h.settle();
    h.setState(m.id, "off");
    assert.equal(await h.provider.snapshot(await h.provider.get(m.id), "wain-task-x"), "ready");
    const restoredFiles = [
      { path: ".wain/serve-token", content: "restored-token" },
      { path: ".wain/cloud.json", content: '{"url":"https://restored.example/api/cloud"}' },
    ];
    const restored = await h.provider.create(restoredFiles, undefined, { image: "wain-task-x" });
    const saved = [...h.box.snapshots.values()].find((s) => s.name === "wain-task-x");
    assert.equal(callsTo("POST", "/v1/machines").at(-1).body.snapshotId, saved.id);
    await h.settle();
    assert.equal(h.box.machines.get(restored.id).state, "running");
    const setup = h.box.calls.filter((c) => c.method === "POST" && c.path.startsWith(`/v1/machines/${restored.id}/`));
    assert.deepEqual(setup.map((c) => [c.path.split("/").at(-1), c.body.argv?.[4], c.body.stdin]), [
      ...restoredFiles.map((f) => ["exec", f.path, f.content]),
      ["exec", ".wain/cloud-machine", restored.id],
      ["ports", undefined, undefined],
    ]);
    await h.provider.deleteSnapshot("wain-task-x");
    assert.equal(await h.provider.snapshotState("wain-task-x"), null);
    assert.equal(callsTo("DELETE", `/v1/snapshots/${saved.id}`)[0].headers["x-confirm-delete"], saved.id);
  });

  test("a suspended machine is woken first, and saved once it runs", async () => {
    h.setState(made.id, "suspended");
    assert.equal(await h.provider.snapshot(await h.provider.get(made.id), "wain-task-y"), "saving");
    assert.equal(h.box.machines.get(made.id).state, "resuming");
    assert.equal(await h.provider.snapshotState("wain-task-y"), null, "nothing saved yet");
    assert.equal(await h.provider.snapshot(await h.provider.get(made.id), "wain-task-y"), "saving", "still waking");
    h.setState(made.id, "running");
    await h.provider.snapshot(await h.provider.get(made.id), "wain-task-y");
    assert.equal(await h.provider.snapshotState("wain-task-y"), "saving", "saved live");
  });

  test("replaying an exact snapshot delete leaves another snapshot with the same name", async () => {
    const name = "wain-task-retirement-fixture";
    const original = h.box.addSnapshot(name);
    assert.deepEqual(await h.provider.snapshotIds(name), [original.id]);
    const replacement = h.box.addSnapshot(name);
    await h.provider.deleteSnapshotById(original.id);
    await h.provider.deleteSnapshotById(original.id);
    assert.deepEqual(await h.provider.snapshotIds(name), [replacement.id]);
    assert.ok(callsTo("DELETE", `/v1/snapshots/${original.id}`).every((call) => call.headers["x-confirm-delete"] === original.id));
  });

  test("exec runs argv with its stdin, out of history, and answers the exit code and output", async () => {
    h.box.onExec((_m, body) => ({ exitCode: 3, stdout: `got ${body.stdin}`, stderr: body.argv.join(" ") }));
    const res = await h.provider.exec(await h.provider.get(made.id), ["sh", "-c", "exit 3"], { stdin: "in", timeoutSeconds: 30 });
    assert.deepEqual(res, { exitCode: 3, stdout: "got in", stderr: "sh -c exit 3" });
    const call = h.box.calls.filter((c) => c.path === `/v1/machines/${made.id}/exec`).at(-1);
    assert.deepEqual(call.body, { argv: ["sh", "-c", "exit 3"], stdin: "in", timeoutSeconds: 30, noHistory: true });
  });

  test("a base build's machine is made with no files: no write and no port", async () => {
    const before = h.box.calls.length;
    const m = await h.provider.create([], undefined, { spec: { vcpus: 4, memMiB: 8192 } });
    await h.settle();
    const after = h.box.calls.slice(before).filter((c) => c.path.startsWith(`/v1/machines/${m.id}/`));
    assert.deepEqual(after.filter((c) => c.method === "POST").map((c) => c.path), [], "nothing written, nothing published");
    assert.equal((await h.provider.get(m.id)).state, "running");
  });

  test("stop shuts a running machine down, and leaves a stopped one", async () => {
    const m = await h.provider.get(made.id);
    assert.equal((await h.provider.stop(m)).state, "stopping");
    assert.equal(h.box.machines.get(made.id).state, "stopping");
    h.box.machines.get(made.id).state = "stopped";
    const stopped = await h.provider.get(made.id);
    assert.equal(stopped.state, "stopped");
    const calls = h.box.calls.length;
    await h.provider.stop(stopped);
    assert.equal(h.box.calls.length, calls, "no call for a machine already down");
  });
});

describe("instabox on a free plan", () => {
  let h;
  before(async () => (h = await openInstabox({ instaboxProvider, plan: { ...PLAN, image: "agent-browser" }, freePlan: true })));
  after(() => h?.close());

  test("a refused idle pause is dropped, and a name no snapshot holds is a template", async () => {
    // The harness saved a snapshot under the plan's image; take it away.
    h.box.snapshots.clear();
    const m = await h.provider.create(FILES);
    const creates = h.box.calls.filter((c) => c.method === "POST" && c.path === "/v1/machines");
    assert.deepEqual(creates.map((c) => c.status), [403, 202]);
    assert.deepEqual(creates[1].body, { templateId: "agent-browser", metadata: { wain: "cloud" }, failFast: true });
    assert.equal(h.box.machines.size, 1);
    await h.settle();
    assert.equal(h.box.machines.get(m.id).files.get(".wain/cloud-machine"), m.id);
  });
});
