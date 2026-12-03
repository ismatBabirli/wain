// Issues, PRs and tickets named in a chat (#191): the whole app against a real
// `wain-serve`, as servers.html runs it, with a box in the corner saying where
// each click on such a link went and what its analytics event carried.
//
//   WAIN_HOME=/tmp/links wain-serve --port 7320 &   # Linear connected, a project attached
//   open "/demo/issue-links.html?local=$(cat /tmp/links/serve-token)"
//
// A page has no system browser, so a link sent there is listed in the box
// rather than opened.

type Internals = { invoke: (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };

await import("./servers");

export {};

const box = document.createElement("pre");
box.style.cssText =
  "position:fixed;right:8px;bottom:8px;z-index:9999;margin:0;padding:8px 10px;font:12px ui-monospace,monospace;" +
  "background:#111;color:#0f0;border-radius:6px;white-space:pre-wrap;max-width:560px;pointer-events:none";
box.textContent = "Click an issue, PR or ticket link.";
document.body.append(box);

const lines: string[] = [];
function log(line: string) {
  lines.push(line);
  box.textContent = lines.slice(-6).join("\n");
}

const internals = (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
const invoke = internals.invoke;
internals.invoke = (cmd, args, options) => {
  if (cmd === "plugin:opener|open_url") {
    log(`System browser ← ${String(args?.url)}`);
    return Promise.resolve(null);
  }
  // Core commands reach the server through `server_invoke`.
  if (cmd === "server_invoke" && args?.cmd === "track_issue_link") log(`event ${JSON.stringify(args.args)}`);
  return invoke(cmd, args, options);
};
