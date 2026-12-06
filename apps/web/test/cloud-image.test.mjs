import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const image = readFileSync(new URL("../../desktop/scripts/cloud-image.sh", import.meta.url), "utf8");
const helper = image.split("<<'HELPER'\n")[1].split("\nHELPER\n")[0];
const current = "m_agrdvgkekef5yxl6jwxwmnvbim";
const source = "m_bgrdvgkekef5yxl6jwxwmnvbim";

function waitForCredentials(t, files, { identity = current, onSleep = "" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "wain-image-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, ".wain");
  const bin = join(home, ".local/bin");
  mkdirSync(state);
  mkdirSync(bin, { recursive: true });
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(state, file), contents);
  const identityPath = join(home, "identity");
  if (identity !== null) writeFileSync(identityPath, `${identity}\n`);
  writeFileSync(join(bin, "sleep"), `#!/bin/bash\n${onSleep}\n`, { mode: 0o755 });
  const result = spawnSync("bash", ["-s", "--", "wait-files"], {
    input: helper,
    env: { ...process.env, HOME: home, WAIN_CLOUD_IDENTITY_FILE: identityPath },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  return { status: result.status, state };
}

const oldFiles = { "serve-token": "old-token", "cloud.json": '{"secret":"old"}' };
const bashOnly = { skip: process.platform === "win32" };

test("the image waits for a new machine's credentials even when a restored disk has both old files", bashOnly, (t) => {
  const { status, state } = waitForCredentials(t, { ...oldFiles, "cloud-machine": source }, {
    onSleep: `printf '%s' 'new-token' > "$HOME/.wain/serve-token"
printf '%s' '{"secret":"new"}' > "$HOME/.wain/cloud.json"
printf '%s' "${current}" > "$HOME/.wain/cloud-machine"`,
  });
  assert.equal(status, 0);
  assert.equal(readFileSync(join(state, "serve-token"), "utf8"), "new-token");
  assert.equal(readFileSync(join(state, "cloud.json"), "utf8"), '{"secret":"new"}');
});

test("the image keeps waiting when the credentials are stale, unmarked or incomplete", bashOnly, (t) => {
  for (const files of [
    { ...oldFiles, "cloud-machine": source },
    oldFiles,
    { "serve-token": "new-token", "cloud-machine": current },
  ]) {
    assert.equal(waitForCredentials(t, files).status, 1);
  }
  assert.equal(waitForCredentials(t, { ...oldFiles, "cloud-machine": current }, { identity: "" }).status, 1);
  assert.equal(waitForCredentials(t, { ...oldFiles, "cloud-machine": source }, { identity: null }).status, 1);
});

test("a same-machine restart accepts its credentials, and unmarked providers keep their existing boot path", bashOnly, (t) => {
  assert.equal(waitForCredentials(t, { ...oldFiles, "cloud-machine": current }).status, 0);
  assert.equal(waitForCredentials(t, oldFiles, { identity: null }).status, 0);
});
