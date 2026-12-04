import assert from "node:assert/strict";
import { createCipheriv, createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import http2 from "node:http2";
import { registerHooks } from "node:module";
import { after, before, describe, test } from "node:test";

/// The push relay's own code against a stand-in APNs on this machine, run
/// straight from its TypeScript. Run with `pnpm test` from apps/web.

// The relay's modules import each other without an extension, as the bundler resolves them.
registerHooks({
  resolve(specifier, context, next) {
    const bare = specifier.startsWith(".") && !/\.[cm]?[jt]s$/.test(specifier);
    return next(bare && context.parentURL?.endsWith(".ts") ? `${specifier}.ts` : specifier, context);
  },
});

const SECRET = "push-test-secret";
process.env.PUSH_HANDLE_SECRET = SECRET;
process.env.APNS_KEY_ID = "TESTKEY123";
process.env.APNS_KEY = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
  type: "pkcs8",
  format: "pem",
});

const { apnsPayload, deliver, phoneId, readAlert, seal, unseal } = await import("../src/lib/push.ts");
const { relayPhone, relaySend } = await import("../src/lib/pushSend.ts");

const iphone = { platform: "apns", token: "ab".repeat(32), env: "production" };
const other = { platform: "apns", token: "cd".repeat(32), env: "production" };
const android = { platform: "fcm", token: "f".repeat(150) };
const notLimited = async () => false;
const alert = (handle) => ({ kind: "done", server: "tag-1", session: "s1", title: "Task", body: "Done", handle });

/// How a handle was sealed before one phone had one handle: a random IV.
function sealedTheOldWay(phone) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", createHash("sha256").update(SECRET).digest(), iv);
  const body = Buffer.concat([c.update(`p${phone.token}`), c.final()]);
  return "dph_" + Buffer.concat([iv, body, c.getAuthTag()]).toString("base64url");
}

describe("handles", () => {
  test("one phone seals to one handle, and another phone to another", () => {
    assert.equal(seal(iphone), seal(iphone));
    assert.notEqual(seal(iphone), seal(other));
    assert.notEqual(seal(iphone), seal({ ...iphone, env: "sandbox" }));
    assert.deepEqual(unseal(seal(iphone)), iphone);
    assert.deepEqual(unseal(seal(android)), android);
  });

  test("every handle sealed for a phone names the same phone", () => {
    const old = sealedTheOldWay(iphone);
    assert.notEqual(old, seal(iphone));
    assert.deepEqual(unseal(old), iphone, "a handle from before still opens");
    const named = (handle) => relayPhone({ handle });
    assert.deepEqual(named(old), { status: 200, body: { phone: phoneId(iphone) } });
    assert.equal(named(seal(iphone)).body.phone, named(old).body.phone);
    assert.notEqual(named(seal(other)).body.phone, named(old).body.phone);
    assert.equal(named("dph_nope").status, 410);
    assert.equal(relayPhone({}).status, 400);
  });
});

describe("alerts", () => {
  test("a known group rides through to the phone, an unknown one is dropped", () => {
    const read = (group) => readAlert({ ...alert("h"), group });
    assert.equal(read("failures").group, "failures");
    assert.equal(apnsPayload(read("asks")).wain.group, "asks");
    assert.equal(read("nonsense").group, undefined);
    assert.equal(read(undefined).group, undefined);
  });
});

describe("sending", () => {
  let apns;
  const streams = [];
  /// The connection each request came in on.
  const on = [];
  /// What the stand-in does with each request, in order; unqueued ones get 200.
  const answers = [];
  before(async () => {
    apns = http2.createServer();
    apns.on("stream", (stream, headers) => {
      streams.push(headers);
      on.push(stream.session);
      const answer = answers.shift();
      if (answer) return answer(stream);
      stream.respond({ ":status": 200 });
      stream.end();
    });
    await new Promise((resolve) => apns.listen(0, "127.0.0.1", resolve));
    process.env.APNS_ORIGIN = `http://127.0.0.1:${apns.address().port}`;
  });
  // A server closes only once its sessions do, and the relay keeps its own open.
  after(() => {
    for (const session of new Set(on)) session.destroy();
    apns.close();
  });

  const reply = (status, reason) => (stream) => {
    stream.respond({ ":status": status });
    stream.end(JSON.stringify({ reason }));
  };

  test("a delivered alert names its phone", async () => {
    const answer = await relaySend(alert(seal(iphone)), notLimited);
    assert.deepEqual(answer, { status: 200, body: { ok: true, phone: phoneId(iphone) } });
    const sent = streams.at(-1);
    assert.equal(sent[":path"], `/3/device/${iphone.token}`);
    assert.equal(sent["apns-collapse-id"], "done-s1");
  });

  test("the provider token moves on a 20-minute boundary", () => {
    const jwt = streams.at(-1).authorization.replace("bearer ", "");
    const { iat } = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
    assert.equal(iat % (20 * 60), 0);
    assert.ok(Date.now() / 1000 - iat < 20 * 60);
  });

  test("a refusal carries APNs' reason, and a dead token says gone", async () => {
    answers.push(reply(429, "TooManyRequests"));
    assert.deepEqual(await relaySend(alert(seal(iphone)), notLimited), {
      status: 502,
      body: { error: "TooManyRequests", upstream: 429, phone: phoneId(iphone) },
    });
    answers.push(reply(400, "BadDeviceToken"));
    assert.deepEqual(await relaySend(alert(seal(iphone)), notLimited), {
      status: 410,
      body: { gone: true, phone: phoneId(iphone) },
    });
  });

  test("the rate limit and a bad request answer before APNs is asked", async () => {
    const before = streams.length;
    assert.deepEqual(await relaySend(alert(seal(iphone)), async () => true), {
      status: 429,
      body: { error: "slow_down", phone: phoneId(iphone) },
    });
    assert.equal((await relaySend(alert("dph_nope"), notLimited)).status, 410);
    assert.equal((await relaySend({ ...alert(seal(iphone)), kind: "nope" }, notLimited)).status, 400);
    assert.equal(streams.length, before);
  });

  test("a connection that dies unanswered is tried once more on a new one", async () => {
    answers.push((stream) => stream.session.destroy());
    const sent = await deliver(iphone.token, "production", { aps: {} }, "c");
    assert.equal(sent.status, 200);
    assert.notEqual(on.at(-1), on.at(-2), "the second try opened its own connection");
  });

  test("a silent connection is given up on and tried once more", async () => {
    const started = Date.now();
    answers.push(() => {});
    const sent = await deliver(iphone.token, "production", { aps: {} }, "c");
    assert.equal(sent.status, 200);
    assert.ok(Date.now() - started < 7_000, "one try waits 5s, not the server's whole 15s");
    assert.notEqual(on.at(-1), on.at(-2));
  });

  test("two tries with no answer say so", async () => {
    answers.push((stream) => stream.session.destroy(), (stream) => stream.session.destroy());
    const sent = await deliver(iphone.token, "production", { aps: {} }, "c");
    assert.equal(sent.status, 0);
    assert.ok(sent.reason);
  });
});
