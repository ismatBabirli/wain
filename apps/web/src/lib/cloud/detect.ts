/// A project's setup as its own files tell it (#259): the runtime, the install
/// command, each app's build and test, and the env names its example files
/// list. Read through the Wain GitHub App off the default branch, so it runs
/// on the site with nothing checked out; a guess the reader corrects, never
/// run. Plain Node, so tests load it.

/// Every tool a base build can bring to a version. A runtime entry names one.
export const TOOLS = ["node", "pnpm", "yarn", "bun", "python", "uv", "poetry", "rust", "go"] as const;
export type Tool = (typeof TOOLS)[number];

/// One tool and the version the project wants, "" for whatever the image has.
export type RuntimeEntry = { tool: Tool; version: string };

/// One app in the repo. `name` is its short name, which steps are named by;
/// commands run from the repo's root.
export type App = { name: string; path: string; build: string; test: string; enabled: boolean };

export type Detected = { env: string[]; runtime: RuntimeEntry[]; install: string; apps: App[] };

/// A repo at one commit: every file's path, and a way to read one.
export type RepoFiles = { paths: string[]; read(path: string): Promise<string | null> };

type Pm = "pnpm" | "yarn" | "npm" | "bun";

/// The version in a pin or a range: "v22.19.0" → "22.19.0", ">=20.10" → "20.10".
export function versionOf(raw: string | undefined | null): string {
  const m = (raw ?? "").match(/\d+(?:\.\d+)*/);
  return m ? m[0] : "";
}

const json = (text: string | null): Record<string, unknown> | null => {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
};

/// A TOML key's string value in its table, read by line: the few keys read
/// here are plain strings, and no TOML parser is worth carrying for them.
function tomlString(text: string | null, table: string, key: string): string {
  let inside = table === "";
  for (const line of (text ?? "").split("\n")) {
    const t = line.trim();
    const head = t.match(/^\[([^\]]+)\]$/);
    if (head) {
      inside = head[1].trim() === table;
      continue;
    }
    const m = inside && t.match(new RegExp(`^${key}\\s*=\\s*["']([^"']*)["']`));
    if (m) return m[1];
  }
  return "";
}

/// A workspace glob as a regex over folder paths: `*` one name, `**` any depth.
function globRegex(glob: string): RegExp {
  const g = glob.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  const body = g
    .split("**")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*"))
    .join(".*");
  return new RegExp(`^${body}$`);
}

/// `packages:` entries of a `pnpm-workspace.yaml`, read by line.
function pnpmGlobs(text: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t && !/^[\s-]/.test(line)) {
      inside = t.startsWith("packages:");
      continue;
    }
    const item = inside && t.startsWith("-") ? t.slice(1).split("#")[0].trim().replace(/^["']|["']$/g, "") : "";
    if (item) out.push(item);
  }
  return out;
}

const script = (m: Record<string, unknown> | null, name: string) => {
  const s = (m?.scripts as Record<string, unknown> | undefined)?.[name];
  // npm init's placeholder test fails on purpose: it is no test.
  return typeof s === "string" && s.trim() !== "" && !s.includes("Error: no test specified");
};

const quoted = (s: string) => (/^[A-Za-z0-9@/._-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/// The command that runs `name` in one workspace package, from the root.
function filtered(pm: Pm, pkg: string, path: string, name: string): string {
  if (pm === "pnpm") return `pnpm --filter ${quoted(pkg)} run ${name}`;
  if (pm === "yarn") return `yarn workspace ${quoted(pkg)} run ${name}`;
  if (pm === "bun") return `bun run --filter ${quoted(pkg)} ${name}`;
  return `npm run ${name} -w ${quoted(path)}`;
}

const basename = (path: string) => path.split("/").pop() || path;
/// An app as a step names it: `@acme/web` reads as `web`.
const short = (pkg: string) => pkg.split("/").pop() || pkg;

async function detectNode(repo: RepoFiles, has: (p: string) => boolean, repoName: string): Promise<Detected | null> {
  const manifest = json(await repo.read("package.json"));
  const lock = { pnpm: has("pnpm-lock.yaml"), bun: has("bun.lock") || has("bun.lockb"), yarn: has("yarn.lock"), npm: has("package-lock.json") };
  if (!manifest && !Object.values(lock).some(Boolean)) return null;

  let pm: Pm = lock.pnpm ? "pnpm" : lock.bun ? "bun" : lock.yarn ? "yarn" : "npm";
  let pmVersion = "";
  const field = typeof manifest?.packageManager === "string" ? manifest.packageManager : "";
  const [fieldName, fieldVersion = ""] = field.split("@");
  if (fieldName === "pnpm" || fieldName === "yarn" || fieldName === "npm" || fieldName === "bun") {
    pm = fieldName;
    pmVersion = versionOf(fieldVersion.split("+")[0]);
  }

  const toolVersions = (await repo.read(".tool-versions")) ?? "";
  const engines = (manifest?.engines as Record<string, unknown> | undefined)?.node;
  const pin = (await repo.read(".nvmrc")) ?? (await repo.read(".node-version"));
  const node = versionOf(pin?.trim()) || versionOf(toolVersions.match(/^nodejs\s+(\S+)/m)?.[1]) || versionOf(typeof engines === "string" ? engines : "");

  const runtime: RuntimeEntry[] = [{ tool: "node", version: node }];
  if (pm !== "npm") runtime.push({ tool: pm, version: pmVersion });

  const install =
    pm === "pnpm"
      ? lock.pnpm ? "pnpm install --frozen-lockfile" : "pnpm install"
      : pm === "yarn"
        ? has(".yarnrc.yml") ? "yarn install --immutable" : lock.yarn ? "yarn install --frozen-lockfile" : "yarn install"
        : pm === "bun"
          ? lock.bun ? "bun install --frozen-lockfile" : "bun install"
          : lock.npm ? "npm ci" : "npm install";

  const pnpmFile = await repo.read("pnpm-workspace.yaml");
  const list = manifest?.workspaces;
  const globs = pnpmFile
    ? pnpmGlobs(pnpmFile)
    : Array.isArray(list)
      ? list
      : Array.isArray((list as { packages?: unknown })?.packages)
        ? (list as { packages: unknown[] }).packages
        : [];
  const include = globs.filter((g): g is string => typeof g === "string" && !g.startsWith("!")).map(globRegex);
  const exclude = globs.filter((g): g is string => typeof g === "string" && g.startsWith("!")).map((g) => globRegex(g.slice(1)));

  const apps: App[] = [];
  const app = (pkg: string, path: string, m: Record<string, unknown> | null, run: (name: string) => string) => {
    const build = script(m, "build") ? run("build") : "";
    const test = script(m, "test") ? run("test") : "";
    apps.push({ name: short(pkg), path, build, test, enabled: Boolean(build || test) });
  };
  if (!include.length) {
    const name = typeof manifest?.name === "string" ? manifest.name : repoName;
    app(name, ".", manifest, (s) => (pm === "npm" ? `npm run ${s}` : `${pm} run ${s}`));
  } else {
    const dirs = repo.paths
      .filter((p) => p.endsWith("/package.json") && !p.includes("node_modules/"))
      .map((p) => p.slice(0, -"/package.json".length))
      .filter((d) => include.some((r) => r.test(d)) && !exclude.some((r) => r.test(d)))
      .sort();
    for (const dir of dirs.slice(0, 50)) {
      const m = json(await repo.read(`${dir}/package.json`));
      if (!m) continue;
      const pkg = typeof m.name === "string" ? m.name : basename(dir);
      app(pkg, dir, m, (s) => filtered(pm, pkg, dir, s));
    }
  }
  return { env: [], runtime, install, apps };
}

async function detectPython(repo: RepoFiles, has: (p: string) => boolean, repoName: string): Promise<Detected | null> {
  const kind = has("uv.lock") ? "uv" : has("poetry.lock") ? "poetry" : has("requirements.txt") ? "pip" : null;
  if (!kind) return null;
  const pyproject = await repo.read("pyproject.toml");
  const requirements = kind === "pip" ? await repo.read("requirements.txt") : null;
  const version = versionOf((await repo.read(".python-version"))?.trim()) || versionOf(tomlString(pyproject, "project", "requires-python"));
  const runtime: RuntimeEntry[] = [{ tool: "python", version }];
  if (kind !== "pip") runtime.push({ tool: kind, version: "" });
  const pytest = /pytest/.test(`${pyproject ?? ""}\n${requirements ?? ""}`) || repo.paths.some((p) => p.startsWith("tests/"));
  // A venv, since Ubuntu's own Python refuses a plain `pip install`.
  const install = kind === "uv" ? "uv sync" : kind === "poetry" ? "poetry install" : "python3 -m venv .venv && .venv/bin/pip install -r requirements.txt";
  const run = kind === "uv" ? "uv run pytest" : kind === "poetry" ? "poetry run pytest" : ".venv/bin/python -m pytest";
  const name = tomlString(pyproject, "project", "name") || tomlString(pyproject, "tool.poetry", "name") || repoName;
  return { env: [], runtime, install, apps: [{ name, path: ".", build: "", test: pytest ? run : "", enabled: pytest }] };
}

async function detectRust(repo: RepoFiles, has: (p: string) => boolean, repoName: string): Promise<Detected | null> {
  if (!has("Cargo.toml")) return null;
  const cargo = await repo.read("Cargo.toml");
  const toolchain = tomlString(await repo.read("rust-toolchain.toml"), "toolchain", "channel") || (await repo.read("rust-toolchain"))?.trim() || "";
  const version = /^(stable|beta|nightly)$/.test(toolchain) ? toolchain : versionOf(toolchain);
  const name = tomlString(cargo, "package", "name") || repoName;
  return {
    env: [],
    runtime: [{ tool: "rust", version }],
    install: "cargo fetch",
    apps: [{ name, path: ".", build: "cargo build", test: "cargo test", enabled: true }],
  };
}

async function detectGo(repo: RepoFiles, has: (p: string) => boolean, repoName: string): Promise<Detected | null> {
  if (!has("go.mod")) return null;
  const mod = (await repo.read("go.mod")) ?? "";
  const version = versionOf(mod.match(/^toolchain\s+go(\S+)/m)?.[1]) || versionOf(mod.match(/^go\s+(\S+)/m)?.[1]);
  const name = short(mod.match(/^module\s+(\S+)/m)?.[1] ?? "") || repoName;
  return {
    env: [],
    runtime: [{ tool: "go", version }],
    install: "go mod download",
    apps: [{ name, path: ".", build: "go build ./...", test: "go test ./...", enabled: true }],
  };
}

const ENV_FILES = [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.local.example"];

/// The names an env example file lists, in its order.
export function envNames(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/// Reads `repo` for its setup. Every language found at the root adds its
/// runtime, its install and its apps, so a Node site with a Rust core gets
/// both. A repo nothing here knows answers empty, for the reader to fill.
export async function detectSetup(repo: RepoFiles, repoName: string): Promise<Detected> {
  const files = new Set(repo.paths);
  const has = (p: string) => files.has(p);
  const found: Detected[] = [];
  for (const detect of [detectNode, detectPython, detectRust, detectGo]) {
    const d = await detect(repo, has, repoName);
    if (d) found.push(d);
  }
  const apps: App[] = [];
  for (const a of found.flatMap((d) => d.apps)) {
    // Two apps one short name apart would name two steps alike.
    let name = a.name;
    for (let n = 2; apps.some((b) => b.name === name); n++) name = `${a.name}-${n}`;
    apps.push({ ...a, name });
  }
  const dirs = new Set([".", ...apps.map((a) => a.path)]);
  const env: string[] = [];
  for (const dir of dirs) {
    for (const f of ENV_FILES) {
      const path = dir === "." ? f : `${dir}/${f}`;
      if (!has(path)) continue;
      for (const name of envNames((await repo.read(path)) ?? "")) if (!env.includes(name)) env.push(name);
    }
  }
  return {
    env,
    runtime: found.flatMap((d) => d.runtime),
    install: found.map((d) => d.install).filter(Boolean).join(" && "),
    apps,
  };
}
