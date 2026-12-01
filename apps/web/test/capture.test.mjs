import assert from "node:assert/strict";
import { test } from "node:test";

/// The server's PostHog counts. Run with `node --test test/capture.test.mjs`
/// from apps/web. The key is read at import, so it is set first.
process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
const { capture, visitorId } = await import("../src/lib/capture.ts");

const cookie = (id) =>
  `other=1; ph_phc_test_posthog=${encodeURIComponent(JSON.stringify({ distinct_id: id, $sesid: [1] }))}`;

test("reads the visitor's id out of the site's PostHog cookie", () => {
  assert.equal(visitorId(new Headers({ cookie: cookie("0193-abc") })), "0193-abc");
});

test("no id without the cookie, from a broken one, or when the browser asks not to be tracked", () => {
  assert.equal(visitorId(new Headers()), undefined);
  assert.equal(visitorId(new Headers({ cookie: "ph_x_posthog=%7Bnot-json" })), undefined);
  assert.equal(visitorId(new Headers({ cookie: cookie("a".repeat(201)) })), undefined);
  assert.equal(visitorId(new Headers({ cookie: cookie("x"), dnt: "1" })), undefined);
  assert.equal(visitorId(new Headers({ cookie: cookie("x"), "sec-gpc": "1" })), undefined);
});

test("posts one anonymous event with the visitor's country and no person", async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return new Response("{}");
  };
  await capture("install_script_fetched", { via: "manual" }, new Headers({ "cf-connecting-ip": "203.0.113.9" }), "id-1");
  assert.equal(sent[0].url, "https://us.i.posthog.com/i/v0/e/");
  assert.deepEqual(sent[0].body, {
    api_key: "phc_test",
    event: "install_script_fetched",
    distinct_id: "id-1",
    properties: { via: "manual", source: "site", $process_person_profile: false, $ip: "203.0.113.9" },
  });
});

test("a failed post never throws", async () => {
  globalThis.fetch = async () => {
    throw new Error("offline");
  };
  const error = console.error;
  console.error = () => {};
  await capture("account_created", {}, new Headers());
  console.error = error;
});
