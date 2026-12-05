import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";

/// What a project's setup is read as from its files (#259), and the pure
/// parts of a base build: its steps, its script, and reading what the machine
/// wrote back. No database.

registerHooks({
  resolve(specifier, context, next) {
    const bare = specifier.startsWith(".") && !/\.[cm]?[jt]s$/.test(specifier);
    return next(bare && context.parentURL?.endsWith(".ts") ? `${specifier}.ts` : specifier, context);
  },
});

const { detectSetup, envNames, versionOf } = await import("../src/lib/cloud/detect.ts");
const { buildPlan, buildScript, readLog, readProgress, runtimeScript, secretsFile } = await import("../src/lib/cloud/bases.ts");
const { envRefusal, stateOf } = await import("../src/lib/cloud/projects.ts");

const repo = (files) => ({ paths: Object.keys(files), read: async (p) => files[p] ?? null });

describe("detecting a setup", () => {
  test("a pnpm monorepo: node and pnpm versions, a frozen install, an app per package named short", async () => {
    const d = await detectSetup(
      repo({
        "package.json": JSON.stringify({ packageManager: "pnpm@9.15.0+sha512.abc", scripts: { build: "x" } }),
        "pnpm-lock.yaml": "",
        "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - '!apps/skip'\n",
        ".nvmrc": "v22.19.0\n",
        ".env.example": "DATABASE_URL=postgres://\n# NOTE=x\nexport API_TOKEN=\nDATABASE_URL=again\n",
        "apps/web/package.json": JSON.stringify({ name: "@acme/web", scripts: { build: "next build", test: "vitest" } }),
        "apps/web/.env.example": "NEXT_PUBLIC_URL=\n",
        "apps/docs/package.json": JSON.stringify({ name: "docs", scripts: { dev: "x", test: 'echo "Error: no test specified" && exit 1' } }),
        "apps/skip/package.json": JSON.stringify({ name: "skip", scripts: { build: "x" } }),
        "apps/web/node_modules/x/package.json": "{}",
      }),
      "acme",
    );
    assert.deepEqual(d.runtime, [
      { tool: "node", version: "22.19.0" },
      { tool: "pnpm", version: "9.15.0" },
    ]);
    assert.equal(d.install, "pnpm install --frozen-lockfile");
    assert.deepEqual(d.apps, [
      { name: "docs", path: "apps/docs", build: "", test: "", enabled: false },
      { name: "web", path: "apps/web", build: "pnpm --filter @acme/web run build", test: "pnpm --filter @acme/web run test", enabled: true },
    ]);
    assert.deepEqual(d.env, ["DATABASE_URL", "API_TOKEN", "NEXT_PUBLIC_URL"]);
  });

  test("a single npm package runs its own scripts; engines give the node version", async () => {
    const d = await detectSetup(
      repo({ "package.json": JSON.stringify({ name: "tool", engines: { node: ">=20.10" }, scripts: { test: "node --test" } }), "package-lock.json": "" }),
      "tool",
    );
    assert.deepEqual(d.runtime, [{ tool: "node", version: "20.10" }]);
    assert.equal(d.install, "npm ci");
    assert.deepEqual(d.apps, [{ name: "tool", path: ".", build: "", test: "npm run test", enabled: true }]);
  });

  test("yarn berry, bun and npm workspaces each run a package their own way", async () => {
    const pkgs = {
      "packages/a/package.json": JSON.stringify({ name: "@x/a", scripts: { build: "b" } }),
    };
    const yarn = await detectSetup(repo({ "package.json": JSON.stringify({ workspaces: ["packages/*"] }), "yarn.lock": "", ".yarnrc.yml": "", ...pkgs }), "r");
    assert.equal(yarn.install, "yarn install --immutable");
    assert.equal(yarn.apps[0].build, "yarn workspace @x/a run build");
    const bun = await detectSetup(repo({ "package.json": JSON.stringify({ workspaces: { packages: ["packages/*"] } }), "bun.lock": "", ...pkgs }), "r");
    assert.equal(bun.install, "bun install --frozen-lockfile");
    assert.equal(bun.apps[0].build, "bun run --filter @x/a build");
    const npm = await detectSetup(repo({ "package.json": JSON.stringify({ workspaces: ["packages/*"] }), ...pkgs }), "r");
    assert.equal(npm.install, "npm install");
    assert.equal(npm.apps[0].build, "npm run build -w packages/a");
  });

  test("python by uv, poetry or pip, with pytest found", async () => {
    const uv = await detectSetup(repo({ "uv.lock": "", "pyproject.toml": '[project]\nname = "svc"\nrequires-python = ">=3.12"\n', "tests/test_a.py": "" }), "r");
    assert.deepEqual(uv.runtime, [{ tool: "python", version: "3.12" }, { tool: "uv", version: "" }]);
    assert.deepEqual([uv.install, uv.apps[0].name, uv.apps[0].test], ["uv sync", "svc", "uv run pytest"]);
    const pip = await detectSetup(repo({ "requirements.txt": "flask\n", ".python-version": "3.11.4\n" }), "app");
    assert.match(pip.install, /venv/);
    assert.deepEqual(pip.apps, [{ name: "app", path: ".", build: "", test: "", enabled: false }]);
  });

  test("a Node site with a Rust core gets both, and two apps of one name stay apart", async () => {
    const d = await detectSetup(
      repo({
        "package.json": JSON.stringify({ name: "core", scripts: { build: "x" } }),
        "Cargo.toml": '[package]\nname = "core"\n',
        "rust-toolchain.toml": '[toolchain]\nchannel = "1.83.0"\n',
      }),
      "core",
    );
    assert.deepEqual(d.runtime.map((r) => r.tool), ["node", "rust"]);
    assert.equal(d.runtime[1].version, "1.83.0");
    assert.equal(d.install, "npm install && cargo fetch");
    assert.deepEqual(d.apps.map((a) => a.name), ["core", "core-2"]);
  });

  test("go reads its toolchain over its go line; an unknown repo is empty", async () => {
    const go = await detectSetup(repo({ "go.mod": "module github.com/acme/api\n\ngo 1.22\ntoolchain go1.23.4\n" }), "r");
    assert.deepEqual(go.runtime, [{ tool: "go", version: "1.23.4" }]);
    assert.equal(go.apps[0].name, "api");
    assert.deepEqual(await detectSetup(repo({ "README.md": "hi" }), "r"), { env: [], runtime: [], install: "", apps: [] });
  });

  test("versions and env names read loosely", () => {
    assert.equal(versionOf("v22"), "22");
    assert.equal(versionOf("^1.2.3"), "1.2.3");
    assert.equal(versionOf("lts/*"), "");
    assert.deepEqual(envNames("A=1\n  export B=2\n#C=3\nnot a line\nA=4\n"), ["A", "B"]);
  });
});

describe("a project's rules", () => {
  test("a variable Wain or the agents read for themselves is refused, with why", () => {
    for (const ok of ["DATABASE_URL", "STRIPE_API_KEY", "_X", "next_public_url"]) assert.equal(envRefusal(ok), null, ok);
    assert.match(envRefusal("PATH"), /Wain sets PATH itself/);
    assert.match(envRefusal("git_dir"), /Wain sets git_dir itself/);
    for (const code of ["BASH_ENV", "env", "PROMPT_COMMAND", "BASH_XTRACEFD", "LD_PRELOAD", "NODE_OPTIONS", "npm_config_node_options", "EDITOR", "JAVA_TOOL_OPTIONS"]) {
      assert.match(envRefusal(code), /run code, in every member's tasks/, code);
    }
    assert.match(envRefusal("ANTHROPIC_API_KEY"), /Settings → Cloud → Your accounts/);
    assert.match(envRefusal("1ABC"), /isn't a variable name/);
    assert.match(envRefusal(""), /A blank name/);
  });

  test("the newest build decides the state, then the base and whether the setup moved past it", () => {
    const at = new Date("2026-12-01T10:00:00Z");
    const later = new Date("2026-12-02T10:00:00Z");
    const base = { startedAt: at };
    assert.equal(stateOf(at, undefined, undefined), "not_built");
    assert.equal(stateOf(at, { status: "building" }, base), "building");
    assert.equal(stateOf(at, { status: "failed" }, base), "failed");
    assert.equal(stateOf(at, { status: "stopped" }, undefined), "stopped");
    assert.equal(stateOf(at, { status: "ready" }, base), "ready");
    assert.equal(stateOf(later, { status: "ready" }, base), "out_of_date");
    assert.equal(stateOf(at, { status: "cancelled" }, base), "ready", "a cancel shows what was there");
    assert.equal(stateOf(at, { status: "cancelled" }, undefined), "not_built");
  });
});

describe("a base build's parts", () => {
  const setup = {
    branch: "main",
    runtime: [{ tool: "node", version: "22" }, { tool: "pnpm", version: "" }],
    install: "pnpm install",
    apps: [
      { name: "web", path: "apps/web", build: "pnpm --filter web build", test: "", enabled: true },
      { name: "off", path: "apps/off", build: "x", test: "y", enabled: false },
      { name: "api", path: ".", build: "", test: "go test ./...", enabled: true },
    ],
  };

  test("steps run in the issue's order, a switched-off app and an empty command left out", () => {
    assert.deepEqual(
      buildPlan(setup).map((p) => p.step.name),
      ["Start the machine", "Clone", "Runtime", "Install", "Build web", "Test api", "Save the base"],
    );
    assert.equal(buildPlan({ ...setup, runtime: [], install: " " }).length, 5);
    assert.equal(runtimeScript(setup.runtime), "use_node '22' && use_pnpm ''");
  });

  test("the script numbers each step as planned and quotes what it runs", () => {
    const s = buildScript("acme/app", { ...setup, install: "echo 'it''s'" });
    assert.match(s, /^step 1 clone$/m);
    assert.match(s, /^step 3 bash -c 'echo '\\''it'\\'''\\''s'\\'''$/m);
    assert.match(s, /^step 6 seal$/m);
    assert.match(s, /DEST="\$HOME\/wain\/app"/);
    assert.match(s, /^unset WAIN_GIT_TOKEN$/m, "the token goes before the project's commands run");
  });

  test("the secrets file quotes every value", () => {
    assert.equal(secretsFile({ A: "x'y", B: "$HOME" }, "ghs_1"), "export A='x'\\''y'\nexport B='$HOME'\nexport WAIN_GIT_TOKEN='ghs_1'\n");
  });

  test("progress marks steps, their times and a failure's exit code", () => {
    const steps = buildPlan(setup).map((p) => p.step);
    const p = readProgress(steps, `1 start 1000\ncommit ${"a".repeat(40)}\n1 done 1500\n2 start 1500\n2 fail 1700 127\nend fail\nexit 1\n`);
    assert.deepEqual(p.steps.slice(1, 3).map((s) => [s.state, s.ms]), [["done", 500], ["failed", 200]]);
    assert.deepEqual(p.steps[2].log, ["Exited with code 127."]);
    assert.deepEqual([p.commit, p.failed, p.sealed, p.exited], ["a".repeat(40), true, false, 1]);
    assert.equal(steps[1].state, "waiting", "the planned steps are left as they were");
  });

  test("a log keeps its newest lines, colours and redraws out, every value masked", () => {
    const lines = readLog("\x1b[32mok\x1b[0m\n10%\r50%\r100%\nkey=hunter22 and abc\n", ["hunter22", "abc"]);
    assert.deepEqual(lines, ["ok", "100%", "key=•••••••• and abc"], "a value under four characters isn't masked");
    assert.equal(readLog(`${"x\n".repeat(300)}`).length, 200);
    assert.equal(readLog("y".repeat(1000))[0].length, 400);
  });
});
