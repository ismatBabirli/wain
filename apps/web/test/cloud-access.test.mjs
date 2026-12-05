import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudOpenTo } from "../src/lib/cloud/access.ts";

/// Who `WAIN_CLOUD_ACCOUNTS` opens Wain Cloud to. That every user route asks
/// it, and answers a no with 404, is cloud-routes.test.mjs's.

test("unset, Cloud is open to every account", () => {
  assert.equal(cloudOpenTo("anyone@example.com", undefined), true);
});

test("set, only the listed emails get in, without case and around spaces", () => {
  const listed = " Ismat@Example.com ,ops@wainhq.com,, ";
  assert.equal(cloudOpenTo("ismat@example.com", listed), true);
  assert.equal(cloudOpenTo("ISMAT@EXAMPLE.COM", listed), true);
  assert.equal(cloudOpenTo("ops@wainhq.com", listed), true);
  assert.equal(cloudOpenTo("someone@example.com", listed), false);
  assert.equal(cloudOpenTo("ismat@example.co", listed), false, "a prefix is not a match");
  assert.equal(cloudOpenTo("", listed), false, "the blank between two commas lets nobody in");
});

test("set but blank, Cloud is open to nobody", () => {
  for (const listed of ["", "  ", ","]) assert.equal(cloudOpenTo("ismat@example.com", listed), false);
});

test("reads the env when no list is passed", (t) => {
  const was = process.env.WAIN_CLOUD_ACCOUNTS;
  t.after(() => (was === undefined ? delete process.env.WAIN_CLOUD_ACCOUNTS : (process.env.WAIN_CLOUD_ACCOUNTS = was)));
  delete process.env.WAIN_CLOUD_ACCOUNTS;
  assert.equal(cloudOpenTo("someone@example.com"), true);
  process.env.WAIN_CLOUD_ACCOUNTS = "ismat@example.com";
  assert.equal(cloudOpenTo("someone@example.com"), false);
  assert.equal(cloudOpenTo("ismat@example.com"), true);
});
