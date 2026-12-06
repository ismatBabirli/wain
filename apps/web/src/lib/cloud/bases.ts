import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { DEFAULT_MACHINE } from "../plans.ts";
import type { Cloud } from "./cloud.ts";
import type { App, RuntimeEntry } from "./detect.ts";
import { installationFor, mintToken } from "./github-app.ts";
import { closeBuildRun, seenBuild, specOf, spentOut } from "./meter.ts";
import type { Machine } from "./provider.ts";
import type { Vault } from "./vault.ts";

/// A project's base (#259): one machine at the default size runs the setup —
/// clone, runtime, install, then each app's build and test — and once every
/// step passes its disk is saved as the base later Cloud tasks of the project
/// start from. The machine runs the setup as one script in the background;
/// nothing waits on it in a request. Every `advanceBuild` reads what it has
/// done since into `cloud_base_build`, called by reads of the project, by the
/// minute's wake job, and once at the start. The machine is metered as a
/// `machine_run` from the start until its disk is sealed, at the default
/// size's rate; saving the disk is the provider's and unbilled.

/// Outside `$HOME`, so the seal's audit never reads it, and removed before the save.
const DIR = "/tmp/wain-base";
/// Where a task's machine clones its repo (`CLONE_DIR` in projects.rs), so one
/// started from the base finds the checkout there and only fetches.
const CLONE_DIR = "wain";
const LOG_LINES = 200;
const LINE_MAX = 400;
/// A build whose machine shows nothing new for this long has stopped on its own.
const STALL_MS = 60 * 60_000;

export type StepKind = "machine" | "clone" | "runtime" | "install" | "build" | "test" | "save";
export type StepState = "waiting" | "running" | "done" | "failed" | "stopped";
/// One step as the setup page draws it. `app` is the app's short name on a
/// build or test step; `log` the step's newest lines, env values masked.
export type Step = { kind: StepKind; name: string; app: string | null; state: StepState; ms: number | null; log: string[] };

export type Setup = { branch: string; runtime: RuntimeEntry[]; install: string; apps: App[] };
export type BuildStatus = "building" | "ready" | "failed" | "cancelled" | "stopped";

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/// One step's shell, or a builtin of the script (`clone`, `seal`), or null for
/// the step the site does itself: starting the machine.
type Planned = { step: Step; run: string | null };

const step = (kind: StepKind, name: string, app: string | null = null): Step => ({ kind, name, app, state: "waiting", ms: null, log: [] });

/// The commands that bring each tool to the version the setup names, or say
/// what the image has where it names none.
export function runtimeScript(runtime: RuntimeEntry[]): string {
  return runtime.map((r) => `use_${r.tool} ${q(r.version)}`).join(" && ") || "true";
}

/// A build's steps in order: the machine, the clone, the runtime, install,
/// then each switched-on app's build and test, and the save.
export function buildPlan(p: Setup): Planned[] {
  const out: Planned[] = [
    { step: step("machine", "Start the machine"), run: null },
    { step: step("clone", "Clone"), run: "clone" },
  ];
  if (p.runtime.length) out.push({ step: step("runtime", "Runtime"), run: runtimeScript(p.runtime) });
  if (p.install.trim()) out.push({ step: step("install", "Install"), run: p.install });
  for (const a of p.apps.filter((a) => a.enabled)) {
    if (a.build.trim()) out.push({ step: step("build", `Build ${a.name}`, a.name), run: a.build });
    if (a.test.trim()) out.push({ step: step("test", `Test ${a.name}`, a.name), run: a.test });
  }
  out.push({ step: step("save", "Save the base"), run: "seal" });
  return out;
}

/// Where the clone comes from. `WAIN_GITHUB_GIT_URL` moves it, as
/// `WAIN_GITHUB_API_URL` moves the API.
const gitBase = () => (process.env.WAIN_GITHUB_GIT_URL || "https://github.com").replace(/\/$/, "");
const apiBase = () => (process.env.WAIN_GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");

/// The script the machine runs. Each step's output goes to `log.<i>` and its
/// start and end to `progress`, as `<i> start|done|fail <ms> [code]`, beside
/// `commit <sha>` once cloned, `sealed` once the disk may be saved, `end fail`
/// at a failed step and `exit <code>` however it ends. Env and the clone
/// token come in a file it reads and deletes before anything else runs.
export function buildScript(slug: string, p: Setup): string {
  const plan = buildPlan(p);
  const dest = `$HOME/${CLONE_DIR}/${slug.split("/")[1]}`;
  const steps = plan
    .map((s, i) => [s.run, i] as const)
    .filter(([run]) => run !== null)
    .map(([run, i]) =>
      run === "clone"
        ? // The token goes with the clone, before any of the project's own commands run.
          `step ${i} clone\nunset WAIN_GIT_TOKEN`
        : run === "seal"
          ? `step ${i} seal`
          : `step ${i} bash -c ${q(run!)}`,
    );
  return `#!/usr/bin/env bash
# Wain Cloud base build for ${slug}, written by the control plane.
set -u
D=${DIR}
mkdir "$D/lock" 2>/dev/null || exit 0
P="$D/progress"
trap 'echo "exit $?" >>"$P"' EXIT
. "$D/secrets"; rm -f "$D/secrets"
exec >>"$D/out" 2>&1 </dev/null
[ -x "$HOME/.local/bin/wain-cloud" ] && eval "$("$HOME/.local/bin/wain-cloud" env)"
export CI=1
DEST="${dest}"
REMOTE=${q(`${gitBase()}/${slug}.git`)}
BRANCH=${q(p.branch)}
GITHUB_API=${q(apiBase())}
now() { date +%s%3N; }
step() {
  local i=$1; shift
  echo "$i start $(now)" >>"$P"
  if ( cd "$DEST" 2>/dev/null || cd "$HOME"; "$@" ) >>"$D/log.$i" 2>&1; then echo "$i done $(now)" >>"$P"
  else local code=$?; echo "$i fail $(now) $code" >>"$P"; echo "end fail" >>"$P"; exit 1; fi
}
clone() {
  cd "$HOME" && mkdir -p "$(dirname "$DEST")" && rm -rf "$DEST" || return 1
  if [ -n "\${WAIN_GIT_TOKEN:-}" ]; then
    # By env, never argv or a file: nothing of the token is left on the disk.
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader \\
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$WAIN_GIT_TOKEN" | base64 -w0)" \\
      git clone --branch "$BRANCH" "$REMOTE" "$DEST" || return 1
    curl -fsS -X DELETE -H "Authorization: Bearer $WAIN_GIT_TOKEN" -H "Accept: application/vnd.github+json" \\
      -H "X-GitHub-Api-Version: 2022-11-28" "$GITHUB_API/installation/token" >/dev/null 2>&1 || true
  else
    git clone --branch "$BRANCH" "$REMOTE" "$DEST" || return 1
  fi
  echo "commit $(git -C "$DEST" rev-parse HEAD)" >>"$P"
}
has() { case "$1" in "$2"|"$2".*) return 0 ;; *) return 1 ;; esac; }
# A function, not a variable: the runtime step runs these in a bash of its own,
# which sees exported functions, and a project's own ARCH is left alone.
wain_arch() { uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/'; }
# Piped straight into tar or sh, a failed download reads as an empty archive or
# script, which bsdtar and sh both take as success; saved first, it's checked.
wain_fetch() {
  curl -fsSL -o "$2" "$1" || { echo "Couldn't download $1."; return 1; }
  [ -s "$2" ] || { echo "Got an empty download from $1."; return 1; }
}
use_node() {
  local want=$1 have; have=$(node -v 2>/dev/null | sed 's/^v//')
  if [ -z "$want" ] || has "$have" "$want"; then echo "Node.js $have"; return; fi
  local arch v; arch=$(wain_arch); arch=\${arch/amd64/x64}
  v=$(curl -fsSL https://nodejs.org/dist/index.json | jq -r --arg w "v$want" '[.[] | .version | select(. == $w or startswith($w + "."))][0] // empty')
  [ -n "$v" ] || { echo "No Node.js release matches $want."; return 1; }
  local share="$HOME/.local/share/node" tmp; tmp=$(mktemp -d)
  wain_fetch "https://nodejs.org/dist/$v/node-$v-linux-$arch.tar.xz" "$tmp/node.tar.xz" || return 1
  mkdir "$tmp/node" && tar -xJf "$tmp/node.tar.xz" -C "$tmp/node" --strip-components 1 || return 1
  rm -rf "$share" && mkdir -p "$HOME/.local/share" "$HOME/.local/bin" && mv "$tmp/node" "$share" && rm -rf "$tmp" || return 1
  for b in node npm npx corepack; do ln -sf "$share/bin/$b" "$HOME/.local/bin/$b"; done
  echo "Node.js $(node -v)"
}
use_global() {
  local tool=$1 want=$2 have; have=$("$tool" --version 2>/dev/null)
  if [ -n "$have" ] && { [ -z "$want" ] || has "$have" "$want"; }; then echo "$tool $have"; return; fi
  npm install -g --silent "$tool\${want:+@$want}" && echo "$tool $("$tool" --version)"
}
use_pnpm() { use_global pnpm "$1"; }
use_yarn() {
  case "$1" in [2-9]*|[1-9][0-9]*) corepack enable --install-directory "$HOME/.local/bin" yarn && corepack install -g "yarn@$1" && echo "yarn $(yarn --version)" ;;
  *) use_global yarn "$1" ;; esac
}
use_bun() {
  local have; have=$(bun --version 2>/dev/null)
  if [ -n "$have" ] && { [ -z "$1" ] || has "$have" "$1"; }; then echo "bun $have"; return; fi
  local tmp; tmp=$(mktemp -d)
  wain_fetch https://bun.sh/install "$tmp/install" && bash "$tmp/install" \${1:+"bun-v$1"} >/dev/null && rm -rf "$tmp" || return 1
  ln -sf "$HOME/.bun/bin/bun" "$HOME/.local/bin/bun" && echo "bun $(bun --version)"
}
use_uv() {
  local have; have=$(uv --version 2>/dev/null | awk '{print $2}')
  if [ -n "$have" ] && { [ -z "$1" ] || has "$have" "$1"; }; then echo "uv $have"; return; fi
  local tmp; tmp=$(mktemp -d)
  wain_fetch "https://astral.sh/uv/\${1:+$1/}install.sh" "$tmp/install.sh" && env UV_NO_MODIFY_PATH=1 sh "$tmp/install.sh" >/dev/null && rm -rf "$tmp" \\
    && echo "uv $(uv --version | awk '{print $2}')"
}
use_python() {
  local have; have=$(python3 --version 2>/dev/null | awk '{print $2}')
  if [ -z "$1" ] || has "$have" "$1"; then echo "Python $have"; return; fi
  command -v uv >/dev/null || use_uv "" || return 1
  uv python install "$1" && echo "Python $1 from uv"
}
use_poetry() {
  command -v uv >/dev/null || use_uv "" || return 1
  uv tool install "poetry\${1:+==$1}" && echo "poetry $(poetry --version)"
}
use_rust() {
  if [ -z "$1" ]; then cargo --version; return; fi
  rustup toolchain install "$1" --profile minimal && rustup default "$1" && cargo --version
}
use_go() {
  local have; have=$(go version 2>/dev/null | awk '{print $3}' | sed 's/^go//')
  if [ -n "$have" ] && { [ -z "$1" ] || has "$have" "$1"; }; then echo "Go $have"; return; fi
  local v; v=$(curl -fsSL 'https://go.dev/dl/?mode=json&include=all' | jq -r --arg w "go$1" '[.[] | select(.stable) | .version | select($w == "go" or . == $w or startswith($w + "."))][0] // empty')
  [ -n "$v" ] || { echo "No Go release matches $1."; return 1; }
  local tmp; tmp=$(mktemp -d)
  wain_fetch "https://go.dev/dl/$v.linux-$(wain_arch).tar.gz" "$tmp/go.tar.gz" || return 1
  rm -rf "$HOME/.local/share/go" && mkdir -p "$HOME/.local/share" "$HOME/.local/bin" || return 1
  tar -xzf "$tmp/go.tar.gz" -C "$HOME/.local/share" && rm -rf "$tmp" || return 1
  ln -sf "$HOME/.local/share/go/bin/go" "$HOME/.local/bin/go" && ln -sf "$HOME/.local/share/go/bin/gofmt" "$HOME/.local/bin/gofmt" && go version
}
seal() {
  # Stops the server the image may have started and clears what is this
  # machine's own, so a task made from the base starts as a fresh machine.
  local helper="$HOME/.local/bin/wain-cloud" out left
  [ -x "$helper" ] || { echo "This machine image has no wain-cloud to seal it with."; return 1; }
  out=$("$helper" seal 2>&1) && { echo "$out"; return 0; }
  # The audit reads the checkout and package stores too, whose sample keys and
  # .env files are the project's own: only a finding anywhere else fails it.
  left=$(printf '%s\\n' "$out" | grep -E '^found' | grep -vF -e "$DEST/" -e "$HOME/.local/share/pnpm/" -e "$HOME/go/pkg/" -e "$HOME/.bun/install/" || true)
  if [ -n "$left" ]; then echo "$out"; return 1; fi
  echo "Sealed. The audit's findings are all inside the checkout and its package stores."
}
export -f has wain_arch wain_fetch use_node use_global use_pnpm use_yarn use_bun use_uv use_python use_poetry use_rust use_go
${steps.join("\n")}
echo sealed >>"$P"
`;
}

/// What the machine is handed before the script starts: the setup's env and
/// the clone token. Read and deleted by the script's first line.
export function secretsFile(env: Record<string, string>, token: string | null): string {
  const lines = Object.entries(env).map(([k, v]) => `export ${k}=${q(v)}`);
  if (token) lines.push(`export WAIN_GIT_TOKEN=${q(token)}`);
  return `${lines.join("\n")}\n`;
}

export type Progress = {
  steps: Step[];
  commit: string | null;
  sealed: boolean;
  failed: boolean;
  /// The script ended, its code; where it ended with neither `sealed` nor a
  /// failed step, something outside the steps killed it.
  exited: number | null;
};

/// Reads the script's `progress` onto the planned steps. A failed step's log
/// gets its exit code as its last line.
export function readProgress(steps: Step[], progress: string): Progress {
  const out = steps.map((s) => ({ ...s }));
  const started = new Map<number, number>();
  const r: Progress = { steps: out, commit: null, sealed: false, failed: false, exited: null };
  for (const line of progress.split("\n")) {
    const [a, b, c, d] = line.trim().split(" ");
    if (a === "sealed") r.sealed = true;
    else if (a === "end" && b === "fail") r.failed = true;
    else if (a === "commit" && /^[0-9a-f]{40,64}$/.test(b ?? "")) r.commit = b;
    else if (a === "exit" && /^\d+$/.test(b ?? "")) r.exited = Number(b);
    const i = Number(a);
    if (!/^\d+$/.test(a) || !out[i]) continue;
    const t = Number(c);
    if (b === "start") {
      started.set(i, t);
      out[i] = { ...out[i], state: "running", ms: null };
    } else if (b === "done" || b === "fail") {
      const from = started.get(i);
      out[i] = { ...out[i], state: b === "done" ? "done" : "failed", ms: from === undefined ? null : Math.max(0, t - from) };
      if (b === "fail" && d) out[i].log = [...out[i].log, `Exited with code ${d}.`].slice(-LOG_LINES);
    }
  }
  return r;
}

/// A log's newest lines, colour codes and carriage-return redraws gone, and
/// every env value of four characters or more masked: a step's output can
/// print what it was given, and logs are kept unsealed.
export function readLog(text: string, secrets: string[] = []): string[] {
  const hidden = secrets.filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);
  const mask = (l: string) => hidden.reduce((line, v) => line.split(v).join("••••••••"), l);
  const lines = text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n")
    .map((l) => (l.includes("\r") ? (l.split("\r").filter(Boolean).pop() ?? "") : l));
  while (lines.at(-1) === "") lines.pop();
  // Masked before cut short, so a value can't straddle the cut.
  return lines.slice(-LOG_LINES).map((l) => mask(l).slice(0, LINE_MAX));
}

/// The sealed env of a project, bound to its row so a sealed blob moved to
/// another project opens nothing.
export const envBound = (projectId: string) => `cloud-env:${projectId}`;

/// A project's env, opened. Null where it can't be opened, which a caller
/// reads as no env rather than handing anything wrong out.
export function openEnv(vault: Vault, projectId: string, sealed: string | null): Record<string, string> | null {
  if (!sealed) return {};
  const text = vault.open(sealed, envBound(projectId));
  if (text === null) return null;
  try {
    return JSON.parse(text) as Record<string, string>;
  } catch {
    return null;
  }
}

/// What a machine's commands get: every name with a value.
export const givenEnv = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));

type BuildRow = {
  id: string;
  projectId: string;
  status: BuildStatus;
  phase: "machine" | "running" | "saving" | null;
  steps: Step[];
  /// The setup as it was when the build started, which its steps were planned from.
  setup: Setup;
  reason: string | null;
  commit: string | null;
  providerId: string | null;
  snapshot: string | null;
  startedBy: string | null;
  startedAt: Date;
  progressAt: Date;
  endedAt: Date | null;
};
export const BUILD = `b.id, b."projectId", b.status, b.phase, b.steps, b.setup, b.reason, b.commit, b."providerId", b.snapshot, b."startedBy", b."startedAt", b."progressAt", b."endedAt"`;

type Loaded = BuildRow & {
  organizationId: string;
  orgName: string;
  slug: string;
  repoId: string;
  env: string | null;
};

async function load(buildId: string): Promise<Loaded | null> {
  const { rows } = await pool.query<Loaded>(
    `select ${BUILD}, p."organizationId", o.name as "orgName", p.slug, p."repoId", p.env
       from cloud_base_build b join cloud_project p on p.id = b."projectId" join organization o on o.id = p."organizationId"
      where b.id = $1`,
    [buildId],
  );
  return rows[0] ?? null;
}

/// The snapshot one build saves its disk as.
export const baseName = (buildId: string) => `wain-base-${buildId}`;

/// Writes to a build still in flight; false where it ended meanwhile.
async function save(id: string, f: { steps?: Step[]; phase?: string; providerId?: string; commit?: string | null; progressed?: boolean }) {
  const { rowCount } = await pool.query(
    `update cloud_base_build set steps = coalesce($2, steps), phase = coalesce($3, phase), "providerId" = coalesce($4, "providerId"),
       commit = coalesce($5, commit), "progressAt" = case when $6 then now() else "progressAt" end
      where id = $1 and status = 'building'`,
    [id, f.steps ? JSON.stringify(f.steps) : null, f.phase ?? null, f.providerId ?? null, f.commit ?? null, !!f.progressed],
  );
  return rowCount === 1;
}

/// Deletes a build's machine. Nothing of it is needed once its disk is saved
/// or the build is over, and a stopped machine still counts against a plan.
async function drop(cloud: Cloud, providerId: string | null) {
  if (!providerId) return;
  const m = await cloud.provider.get(providerId).catch(() => null);
  if (m) await cloud.provider.delete(m).catch((e) => console.error(`base build: ${providerId} not deleted:`, e));
}

const count = (event: string, properties: Record<string, string>) => void capture(event, properties, new Headers());

const seconds = (b: { startedAt: Date }) => Math.max(0, Math.round((Date.now() - b.startedAt.getTime()) / 1000));

/// Ends a build that did not pass: the step under way is marked, its machine
/// deleted, its run closed and any snapshot it began dropped. A build already
/// over is left as it is.
export async function endBuild(
  cloud: Cloud,
  buildId: string,
  status: Exclude<BuildStatus, "building" | "ready">,
  reason: string | null,
  steps?: Step[],
  db: Pick<typeof pool, "query"> = pool,
) {
  const { rows } = await db.query<{ steps: Step[]; phase: string | null; providerId: string | null; startedAt: Date }>(
    `select steps, phase, "providerId", "startedAt" from cloud_base_build where id = $1 and status = 'building'`,
    [buildId],
  );
  if (!rows[0]) return;
  const now = steps ?? rows[0].steps;
  // The step it ended on, unless one is already marked failed: the one
  // running, else the next.
  const running = now.findIndex((s) => s.state === "running");
  const idx = now.some((s) => s.state === "failed") ? -1 : running !== -1 ? running : now.findIndex((s) => s.state === "waiting");
  const marked = now.map((s, i) => (i === idx ? { ...s, state: (status === "failed" ? "failed" : "stopped") as StepState } : s));
  const ended = await db.query<{ providerId: string | null; phase: string | null }>(
    `update cloud_base_build set status = $2, reason = $3, steps = $4, phase = null, "endedAt" = now()
      where id = $1 and status = 'building' returning "providerId", phase`,
    [buildId, status, reason, JSON.stringify(marked)],
  );
  if (!ended.rows[0]) return;
  await closeBuildRun(buildId, db);
  // Read back from the update: a machine made a moment ago is named there.
  await drop(cloud, ended.rows[0].providerId);
  if (rows[0].phase === "saving") await cloud.provider.deleteSnapshot(baseName(buildId)).catch((e) => console.error(`base build ${buildId}:`, e));
  const failedAt = marked.find((s) => s.state === "failed");
  count("cloud_base_build", {
    outcome: status,
    ...(status === "failed" && { step: reason?.startsWith("No progress") ? "timeout" : (failedAt?.kind ?? "unknown") }),
    seconds: String(seconds(rows[0])),
  });
}

/// The build passed: its disk is the project's base now. The machine goes,
/// and so does every older base of the project, whose snapshots nothing uses.
async function finish(cloud: Cloud, b: Loaded, providerId: string) {
  const at = b.steps.length - 1;
  // The save's time is what the rest of the build leaves of the whole.
  const before = b.steps.slice(0, at).reduce((n, s) => n + (s.ms ?? 0), 0);
  const ms = Math.max(0, Date.now() - b.startedAt.getTime() - before);
  const steps = b.steps.map((s, i) => (i === at ? { ...s, state: "done" as const, ms } : s));
  const { rowCount } = await pool.query(
    `update cloud_base_build set status = 'ready', phase = null, steps = $2, snapshot = $3, "endedAt" = now() where id = $1 and status = 'building'`,
    [b.id, JSON.stringify(steps), baseName(b.id)],
  );
  await drop(cloud, providerId);
  if (!rowCount) return;
  const { rows } = await pool.query<{ id: string; snapshot: string }>(
    `select id, snapshot from cloud_base_build where "projectId" = $1 and id <> $2 and snapshot is not null`,
    [b.projectId, b.id],
  );
  for (const old of rows) {
    await cloud.provider
      .deleteSnapshot(old.snapshot)
      .then(() => pool.query(`update cloud_base_build set snapshot = null where id = $1`, [old.id]))
      .catch((e) => console.error(`base build ${old.id}: old base not deleted:`, e));
  }
  count("cloud_base_build", { outcome: "passed", seconds: String(seconds(b)) });
}

/// A token that clones the project's repo and nothing else, for an hour.
async function cloneToken(b: Loaded): Promise<string> {
  const inst = await installationFor(b.slug);
  if (!inst) throw new Error(`The Wain GitHub App isn't installed on ${b.slug} any more.`);
  return (await mintToken(inst.id, { id: Number(b.repoId) }, { contents: "read", metadata: "read" })).token;
}

/// Writes the script and its secrets onto the machine and starts it, apart
/// from this call. Safe to repeat: the script runs once whatever starts it.
async function launch(cloud: Cloud, m: Machine, b: Loaded, env: Record<string, string>, token: string) {
  const put = async (name: string, content: string) => {
    const res = await cloud.provider.exec(m, ["sh", "-c", `mkdir -p ${DIR} && umask 077 && cat > ${DIR}/$1`, "sh", name], { stdin: content });
    if (res.exitCode !== 0) throw new Error(`writing ${name}: ${res.stderr.trim()}`);
  };
  await put("run.sh", buildScript(b.slug, b.setup));
  await put("secrets", secretsFile(env, token));
  const res = await cloud.provider.exec(m, ["sh", "-c", `setsid -f bash ${DIR}/run.sh >/dev/null 2>&1 </dev/null`]);
  if (res.exitCode !== 0) throw new Error(`starting the build: ${res.stderr.trim()}`);
}

/// Reads `progress`, the script's own output, and the log of every step not
/// over yet, in one call.
async function readMachine(cloud: Cloud, m: Machine, b: Loaded) {
  const open = b.steps.map((s, i) => [s, i] as const).filter(([s]) => s.state === "waiting" || s.state === "running").map(([, i]) => i);
  const mark = `--wain-${b.id.slice(0, 8)}`;
  const tails = open.map((i) => `[ -f ${DIR}/log.${i} ] && { echo '${mark} ${i}'; tail -n ${LOG_LINES} ${DIR}/log.${i}; echo; }`).join("; ");
  const res = await cloud.provider.exec(m, [
    "sh",
    "-c",
    `cat ${DIR}/progress 2>/dev/null; echo '${mark} out'; tail -n 20 ${DIR}/out 2>/dev/null; echo; ${tails || "true"}`,
  ]);
  const parts = res.stdout.split(new RegExp(`^${mark} `, "m"));
  const logs = new Map<number, string>();
  let out = "";
  for (const part of parts.slice(1)) {
    const nl = part.indexOf("\n");
    const name = part.slice(0, nl === -1 ? undefined : nl).trim();
    const body = nl === -1 ? "" : part.slice(nl + 1);
    if (name === "out") out = body;
    else if (/^\d+$/.test(name)) logs.set(Number(name), body);
  }
  return { progress: parts[0] ?? "", out, logs };
}

/// Moves one build on by whatever its machine has done since, under a lock so
/// two calls for one build never overlap: a second returns at once.
export async function advanceBuild(cloud: Cloud, buildId: string): Promise<void> {
  const client = await pool.connect();
  let locked = false;
  try {
    const key = `wain-base:${buildId}`;
    locked = (await client.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext($1)) as ok`, [key])).rows[0].ok;
    if (!locked) return;
    try {
      await move(cloud, buildId);
    } finally {
      await client.query(`select pg_advisory_unlock(hashtext($1))`, [key]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

/// Every build in flight, moved on: the minute's wake job, so a build nobody
/// watches still ends, times out or stops at $0, and frees its slot.
export async function advanceBuilds(cloud: Cloud) {
  const { rows } = await pool.query<{ id: string }>(`select id from cloud_base_build where status = 'building' order by "startedAt"`);
  for (const { id } of rows) await advanceBuild(cloud, id).catch((e) => console.error(`base build ${id}: not moved on:`, e));
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function move(cloud: Cloud, buildId: string) {
  const b = await load(buildId);
  if (!b || b.status !== "building") return;
  const { provider } = cloud;
  // Saving costs nothing, so only a build still running stops for credit.
  if (b.phase !== "saving") {
    if (await spentOut(cloud.billing, b.organizationId)) return endBuild(cloud, b.id, "stopped", `Stopped: ${b.orgName} is out of Cloud time.`);
    await seenBuild(b.id);
  }
  if (Date.now() - b.progressAt.getTime() > STALL_MS) return endBuild(cloud, b.id, "failed", "No progress for an hour, so the build stopped.");

  if (!b.providerId) {
    let made: Machine;
    try {
      made = await provider.create([], undefined, { spec: specOf(DEFAULT_MACHINE) });
    } catch (e) {
      return endBuild(cloud, b.id, "failed", `Couldn't start a machine: ${errorText(e)}`);
    }
    const steps = b.steps.map((s, i) => (i === 0 ? { ...s, state: "running" as const } : s));
    // Cancelled while the machine was being made: nothing else would delete it.
    if (!(await save(b.id, { providerId: made.id, steps, progressed: true }))) await drop(cloud, made.id);
    return;
  }

  const m = await provider.get(b.providerId);
  if (!m) return endBuild(cloud, b.id, "failed", "The build's machine is gone.");
  if (m.state === "error") return endBuild(cloud, b.id, "failed", "The build's machine failed.");

  if (b.phase === "machine") {
    if (m.state !== "running") return;
    const env = openEnv(cloud.vault, b.projectId, b.env);
    if (!env) return endBuild(cloud, b.id, "failed", "The project's environment variables couldn't be opened. Save them again.");
    let token: string;
    try {
      token = await cloneToken(b);
    } catch (e) {
      const steps = b.steps.map((s, i) => (i === 0 ? { ...s, state: "done" as const } : i === 1 ? { ...s, state: "failed" as const, log: [errorText(e)] } : s));
      return endBuild(cloud, b.id, "failed", null, steps);
    }
    try {
      await launch(cloud, m, b, givenEnv(env), token);
    } catch (e) {
      // A machine just up may not take commands yet: tried again next time,
      // and the hour without progress ends it if it never does.
      console.error(`base build ${b.id}: not started yet: ${errorText(e)}`);
      return;
    }
    const ms = Date.now() - b.startedAt.getTime();
    await save(b.id, { phase: "running", steps: b.steps.map((s, i) => (i === 0 ? { ...s, state: "done", ms } : s)), progressed: true });
    return;
  }

  if (b.phase === "running") {
    // The provider's own idle pause took it: woken, since the script is mid-step.
    if (m.state === "stopped") {
      await provider.resume(m).catch((e) => console.error(`base build ${b.id}: not woken:`, e));
      return;
    }
    if (m.state !== "running") return;
    await provider.keepAwake(m).catch((e) => console.error(`base build ${b.id}: no keep-awake:`, e));
    let read;
    try {
      read = await readMachine(cloud, m, b);
    } catch (e) {
      console.error(`base build ${b.id}: progress not read: ${errorText(e)}`);
      return;
    }
    const secrets = Object.values(openEnv(cloud.vault, b.projectId, b.env) ?? {});
    const withLogs = b.steps.map((s, i) => (read.logs.has(i) ? { ...s, log: readLog(read.logs.get(i)!, secrets) } : s));
    const p = readProgress(withLogs, read.progress);
    const progressed = JSON.stringify(p.steps) !== JSON.stringify(b.steps) || (p.commit !== null && p.commit !== b.commit);
    if (p.failed) {
      await save(b.id, { steps: p.steps, commit: p.commit });
      return endBuild(cloud, b.id, "failed", null, p.steps);
    }
    if (!p.sealed && p.exited !== null) {
      const why = readLog(read.out, secrets).filter(Boolean).at(-1);
      return endBuild(cloud, b.id, "failed", `The build stopped before it finished${why ? `: ${why}` : "."}`, p.steps);
    }
    if (!p.sealed) {
      await save(b.id, { steps: p.steps, commit: p.commit, progressed });
      return;
    }
    // Sealed: the script's folder goes, the run ends, and the machine stops,
    // since a disk at rest saves whole.
    await provider.exec(m, ["rm", "-rf", DIR]).catch((e) => console.error(`base build ${b.id}: ${DIR} not removed:`, e));
    await closeBuildRun(b.id);
    const at = p.steps.length - 1;
    const steps = p.steps.map((s, i) => (i === at ? { ...s, state: "running" as const } : s));
    if (await save(b.id, { phase: "saving", steps, commit: p.commit, progressed: true })) await provider.stop(m);
    return;
  }

  // Saving: stopped first, then saved once, then waited on.
  if (m.state === "running") {
    await provider.stop(m);
    return;
  }
  if (m.state !== "stopped") return;
  const name = baseName(b.id);
  const state = await provider.snapshotState(name);
  if (state === null) {
    await provider.snapshot(m, name);
    await save(b.id, { progressed: true });
    return;
  }
  if (state === "failed") return endBuild(cloud, b.id, "failed", "Couldn't save the base. Rebuild to try again.");
  if (state === "ready") return finish(cloud, b, m.id);
}
