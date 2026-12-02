// Drives the pack's Chromium in a bare container over the DevTools protocol:
// which font draws each script, a screenshot with ink where every line is,
// Wain's own key events reaching an input, and an HTTPS page. Prints what it
// saw as JSON; exits 1 on any failure. Node 22+, for its WebSocket.
//
//   node check.mjs <port> <page url> <screenshot.png>
import { writeFileSync } from "node:fs";

const [port, pageUrl, shotPath] = process.argv.slice(2);

// The font each line must be drawn in. Latin, Azerbaijani, Cyrillic and
// Greek in either Latin set; Chinese, Japanese and Korean in their own face
// of the one TTC, picked by the line's lang; emoji in colour. A line may
// also use a Latin font, for its spaces.
const LATIN = /^(Liberation|DejaVu) Sans$/;
const FONTS = {
  latin: LATIN,
  azerbaijani: LATIN,
  cyrillic: LATIN,
  greek: LATIN,
  chinese: /^Noto Sans CJK SC$/,
  japanese: /^Noto Sans CJK JP$/,
  korean: /^Noto Sans CJK KR$/,
  emoji: /^Noto Color Emoji$/,
  mono: /^(Liberation Mono|DejaVu Sans Mono)$/,
};

// What `wain browser type` and `press` send (automation.rs's key_events):
// insertText for text, keyDown with text for a printable key, rawKeyDown with
// a virtual key code for a named key or a chord.
const KEYS = {
  x: { key: "x", code: "KeyX", vk: 88, text: "x" },
  "!": { key: "!", code: "", vk: 0, text: "!" },
  Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  "ctrl+a": { key: "a", code: "KeyA", vk: 65, modifiers: 2 },
};

const report = { fonts: {}, ink: {}, typed: {}, https: null, failures: [] };
const { failures } = report;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = setTimeout(() => {
  failures.push("gave up after 3 minutes");
  finish();
}, 180_000);

try {
  await run(await connect());
} catch (e) {
  failures.push(e.message);
}
finish();

function finish() {
  clearTimeout(deadline);
  console.log(JSON.stringify(report, null, 2));
  process.exit(failures.length ? 1 : 0);
}

/** A page target and the two halves of talking to it: calls and events. */
async function connect() {
  let url;
  for (let i = 0; i < 60 && !url; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" });
      if (res.ok) url = (await res.json()).webSocketDebuggerUrl;
    } catch {}
    if (!url) await sleep(500);
  }
  if (!url) throw new Error("Chromium never answered on its DevTools port");
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("the DevTools socket did not open"));
  });
  let lastId = 0;
  const calls = new Map();
  ws.onclose = () => {
    for (const call of calls.values()) call.reject(new Error(`${call.method}: Chromium closed the DevTools socket`));
    calls.clear();
  };
  const waiters = new Set();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    const call = calls.get(msg.id);
    if (call) {
      calls.delete(msg.id);
      if (msg.error) call.reject(new Error(`${call.method}: ${msg.error.message}`));
      else call.resolve(msg.result);
      return;
    }
    for (const w of waiters) if (w.method === msg.method) w.resolve(msg.params);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      calls.set(id, { method, resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  // Settles once, and never later than `ms`; no timer outlives it.
  const event = (method, ms = 30_000) =>
    new Promise((resolve, reject) => {
      const w = {
        method,
        resolve: (params) => {
          waiters.delete(w);
          clearTimeout(timer);
          resolve(params);
        },
      };
      const timer = setTimeout(() => {
        waiters.delete(w);
        reject(new Error(`no ${method} within ${ms / 1000}s`));
      }, ms);
      waiters.add(w);
    });
  return { send, event };
}

async function run({ send, event }) {
  async function navigate(url) {
    const loaded = event("Page.loadEventFired");
    loaded.catch(() => {});
    const { errorText } = await send("Page.navigate", { url });
    if (errorText) throw new Error(`${url}: ${errorText}`);
    await loaded;
  }
  async function evaluate(expression) {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  async function press(name) {
    const { key, code, vk, text, modifiers = 0 } = KEYS[name];
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    const down = text ? { ...base, type: "keyDown", text, unmodifiedText: text } : { ...base, type: "rawKeyDown" };
    await send("Input.dispatchKeyEvent", down);
    await send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  await send("Page.enable");
  await send("DOM.enable");
  await send("CSS.enable");
  await navigate(pageUrl);

  // The platform fonts Blink actually drew each line in, never a guess from CSS.
  const { root } = await send("DOM.getDocument");
  for (const [id, want] of Object.entries(FONTS)) {
    const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${id}` });
    const { fonts: used } = await send("CSS.getPlatformFontsForNode", { nodeId });
    report.fonts[id] = used.map((f) => `${f.familyName} (${f.glyphCount})`);
    const right = used.some((f) => want.test(f.familyName));
    const stray = used.some((f) => !want.test(f.familyName) && !LATIN.test(f.familyName));
    if (!right || stray) failures.push(`${id} is drawn in ${report.fonts[id].join(", ") || "nothing"}`);
  }

  // Ink in the screenshot itself, line by line, read back through a canvas.
  const shot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(shotPath, Buffer.from(shot.data, "base64"));
  report.ink = await evaluate(`(async () => {
    const img = new Image();
    img.src = "data:image/png;base64,${shot.data}";
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const out = {};
    for (const id of ${JSON.stringify(Object.keys(FONTS))}) {
      const r = document.getElementById(id).getBoundingClientRect();
      const px = ctx.getImageData(r.x, r.y, Math.ceil(r.width), Math.ceil(r.height)).data;
      let n = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] < 600) n++;
      out[id] = n;
    }
    return out;
  })()`);
  for (const [id, n] of Object.entries(report.ink)) {
    if (n < 200) failures.push(`${id} has ${n} inked pixels in the screenshot`);
  }

  // On a box with no xkb-data these must still type, edit, submit and select.
  const value = () => evaluate(`document.getElementById("box").value`);
  await evaluate(`document.getElementById("box").focus()`);
  await send("Input.insertText", { text: "Wain ə 中文" });
  for (const name of ["x", "Backspace", "!"]) await press(name);
  const typed = { value: await value() };
  for (const name of ["Enter", "ctrl+a", "Backspace"]) await press(name);
  Object.assign(typed, await evaluate(`({ keys: window.keys, submitted: window.submitted })`), { cleared: await value() });
  report.typed = typed;
  if (typed.value !== "Wain ə 中文!") failures.push(`the input held ${JSON.stringify(typed.value)}`);
  if (typed.keys.join(" ") !== "x/KeyX Backspace/Backspace !/ Enter/Enter a/KeyA Backspace/Backspace") {
    failures.push(`keydown saw ${typed.keys.join(" ")}`);
  }
  if (!typed.submitted) failures.push("Enter did not submit the form");
  if (typed.cleared !== "") failures.push(`ctrl+a then Backspace left ${JSON.stringify(typed.cleared)}`);

  // Chromium verifies TLS against its own root store, so a box with no CA
  // bundle still loads HTTPS. The network can blink; three tries.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await navigate("https://example.com/");
      report.https = await evaluate("document.title");
      break;
    } catch (e) {
      report.https = `failed: ${e.message}`;
      if (attempt < 3) await sleep(3000);
    }
  }
  if (report.https !== "Example Domain") failures.push(`https://example.com/ gave ${JSON.stringify(report.https)}`);
}
