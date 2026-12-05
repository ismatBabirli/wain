import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { boatProvider } from "../src/lib/cloud/boat.ts";
import { fakeProvider } from "../src/lib/cloud/fake.ts";
import { instaboxProvider } from "../src/lib/cloud/instabox.ts";
import { openBoat } from "./fake-boat.mjs";
import { openInstabox } from "./fake-instabox.mjs";

/// Every Wain Cloud provider against one contract, so a new provider is added
/// by passing this file a harness for it. Run with `pnpm test` from apps/web.

const PLAN = { image: "wain-cloud", port: 7417, idleSeconds: 900 };
const FILES = [{ path: ".wain/serve-token", content: "t" }];

/// A harness: the provider, a way to move a machine's state as its provider
/// would, and `settle` for work left in the background. `saves: false` is a
/// provider that keeps no snapshots, whose machine keeps its disk instead.
function contract(name, open, { saves = true } = {}) {
  describe(`${name} keeps the provider contract`, () => {
    let h;
    before(async () => (h = await open()));
    after(() => h?.close());

    let made;
    test("create answers a starting machine, and lists it", async () => {
      made = await h.provider.create(FILES);
      assert.equal(made.state, "starting");
      assert.equal(typeof made.id, "string");
      assert.deepEqual((await h.provider.list()).map((m) => m.id), [made.id]);
      await h.settle();
    });

    test("get finds a machine it made and nothing else", async () => {
      assert.equal((await h.provider.get(made.id))?.id, made.id);
      assert.equal(await h.provider.get("nope"), null);
    });

    test("a running machine has its url", async () => {
      h.setState(made.id, "running");
      const m = await h.provider.get(made.id);
      assert.equal(m.state, "running");
      assert.match(m.url, /^wss:\/\//);
    });

    test("keepAwake on a running machine is taken", async () => {
      await h.provider.keepAwake(await h.provider.get(made.id));
    });

    test("pause stops it, resume starts it again at the same address", async () => {
      const paused = await h.provider.pause(await h.provider.get(made.id));
      assert.equal(paused.id, made.id);
      assert.ok(["stopping", "stopped"].includes(paused.state), paused.state);
      h.setState(made.id, "stopped");
      const stopped = await h.provider.get(made.id);
      const resumed = await h.provider.resume(stopped);
      assert.equal(resumed.state, "starting");
      assert.equal(resumed.url, stopped.url);
      await h.settle();
    });

    test("a snapshot is saved under its name, looked at, and deleted", { skip: !saves && "keeps no snapshots" }, async () => {
      h.setState(made.id, "running");
      assert.equal(await h.provider.snapshotState("wain-task-x"), null);
      const state = await h.provider.snapshot(await h.provider.get(made.id), "wain-task-x");
      assert.ok(["saving", "ready"].includes(state), state);
      assert.ok(["saving", "ready"].includes(await h.provider.snapshotState("wain-task-x")));
      await h.provider.deleteSnapshot("wain-task-x");
      assert.equal(await h.provider.snapshotState("wain-task-x"), null);
      await h.provider.deleteSnapshot("wain-task-x");
    });

    test("a tag finds the machine made with it until it is deleted", async () => {
      const tagged = await h.provider.create(FILES, "nonce-1");
      await h.settle();
      assert.equal((await h.provider.tagged("nonce-1"))?.id, tagged.id);
      assert.equal(await h.provider.tagged("nonce-2"), null);
      await h.provider.delete(tagged);
      assert.equal(await h.provider.tagged("nonce-1"), null);
    });

    test("delete takes the machine off the list for good", async () => {
      await h.provider.delete(await h.provider.get(made.id));
      assert.equal(await h.provider.get(made.id), null);
      assert.deepEqual(await h.provider.list(), []);
    });
  });
}

contract("fake", async () => {
  const fake = fakeProvider(PLAN);
  return { provider: fake.provider, setState: fake.set, settle: async () => {}, close: () => {} };
});

contract("instabox", () => openInstabox({ instaboxProvider, plan: PLAN }));

contract("boat", () => openBoat({ boatProvider, plan: { ...PLAN, image: "bsh_wain" } }), { saves: false });
