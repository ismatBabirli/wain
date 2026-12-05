import assert from "node:assert/strict";
import { test } from "node:test";
import { PLANS } from "../src/lib/plans.ts";
import { blocked, greyed } from "../src/lib/cloud/picker.ts";

/// The machine picker's lines (#256) that need no database: why an org's
/// Cloud row is greyed, in `admit`'s order, and the plan a size past the
/// plan needs.

test("a greyed Cloud row says why, the way the picker words it", () => {
  assert.deepEqual(greyed("Side Projects", null, 0, 10), { code: "no_plan", message: "No plan on Side Projects" });
  const at = (leftCents) => ({ plan: "plus", trial: false, leftCents });
  assert.deepEqual(greyed("Plorigo", at(0), 0, 10), { code: "out_of_time", message: "Plorigo is out of Cloud time" });
  assert.deepEqual(greyed("Plorigo", at(3120), 10, 10), {
    code: "machine_cap",
    message: "Plorigo has 10 of 10 Cloud machines awake.",
  });
  assert.equal(greyed("Plorigo", at(3120), 9, 10), null);
  // Out of time outranks the cap, as a start checks it.
  assert.equal(greyed("Plorigo", at(0), 10, 10).code, "out_of_time");
});

test("a size past the plan names the cheapest plan that takes it", () => {
  assert.deepEqual(blocked(PLANS.free), { "8cpu-16gb": "Plus and up" });
  assert.deepEqual(blocked(PLANS.plus), {});
  assert.deepEqual(blocked(PLANS.pro), {});
});
