import { randomUUID } from "node:crypto";
import {
  CreateRejected,
  type ExecResult,
  type File,
  type Machine,
  type MachineLookup,
  type Plan,
  type Provider,
  ProviderError,
  type SnapshotState,
  type Spec,
  StartRejected,
  type State,
} from "./provider.ts";

/// Wain Cloud on Instabox: one Instabox machine per Wain Cloud machine, each
/// carrying the metadata `wain=cloud` and listed by it, so nothing here keeps
/// state. Calls checked against https://api.instabox.sh/v1/openapi.json; REST
/// rather than the SDK, which has no ports.

/// A machine as Instabox answers it. Only the fields Wain Cloud reads.
type Box = { id: string; state?: string; operationId?: string | null; metadata?: Record<string, string> | null; updatedAt?: string };
type Operation = { id: string; machineId: string; state: "queued" | "running" | "succeeded" | "failed"; updatedAt?: string; error?: { code?: string; message?: string } | null };
type Saved = { id: string; name: string; status: string; sizeLocked?: boolean; defaultSpec?: Spec };

const CLOUD = { key: "wain", value: "cloud" };
/// Carries `create`'s tag.
const TAG = "wain-tag";
/// wain-serve's URL, written once the files are in and the port is published,
/// so a list reads it without asking for each machine's ports.
const URL_KEY = "wain-url";
/// One lease per machine, renewed by every busy heartbeat.
const LEASE = "wain-busy";
const CREDENTIAL_OWNER = ".wain/cloud-machine";
const MACHINE_ID = /^m_[a-z2-7]{26}$/;
const SNAPSHOT_ID = /^(sn|im)_/;

const STATES: Record<string, State> = {
  creating: "starting",
  starting: "starting",
  resuming: "starting",
  running: "running",
  stopping: "stopping",
  suspending: "stopping",
  deleting: "stopping",
  stopped: "stopped",
  suspended: "stopped",
  error: "error",
};
const stateOf = (state: string | undefined): State => STATES[state ?? ""] ?? "starting";
/// Gone, or going: a delete is final, so the machine is off the list at once.
const gone = (b: Box) => b.state === "deleting" || b.state === "deleted";

export type InstaboxConfig = {
  apiKey: string;
  apiUrl?: string;
  plan: Plan;
  /// Runs work after the answer has gone (Next's `after`): writing the files
  /// and publishing the port, which need the machine up.
  background: (task: () => Promise<void>) => void;
  /// How long background work waits for a machine to come up.
  upSeconds?: number;
};

export function instaboxProvider({ apiKey, apiUrl, plan, background, upSeconds = 180 }: InstaboxConfig): Provider {
  const base = apiUrl || "https://api.instabox.sh";
  let sizesRead: { at: number; specs: Spec[] } | null = null;

  /// One Instabox call. A change takes a fresh `Idempotency-Key`, which
  /// Instabox requires on every lifecycle call, unless its caller supplies the original key.
  async function api<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        "X-API-Key": apiKey,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(method === "GET" ? {} : { "Idempotency-Key": randomUUID() }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(45_000),
    }).catch((e: Error) => {
      throw new ProviderError(502, "instabox_unreachable", e.message);
    });
    if (res.status === 204) return undefined as T;
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = json?.error ?? {};
      const { status } = res;
      const code = err.code ?? `http_${status}`;
      const message = err.message ?? res.statusText;
      // Only a terminal rejection from the create POST can rule out a machine.
      if (method === "POST" && path === "/v1/machines" && err.retryable === false && err.operationId === null &&
          ((status === 404 && code === "not_found") || ((status === 400 || status === 403) && code === "spec_not_allowed"))) {
        throw new CreateRejected(status, code, message);
      }
      throw new ProviderError(status, code, message);
    }
    return json as T;
  }

  const machine = (b: Box): Machine => ({ id: b.id, state: stateOf(b.state), url: b.metadata?.[URL_KEY] ?? null, ...(b.updatedAt ? { updatedAt: b.updatedAt } : {}) });

  async function listCloud(extra: [string, string][] = []): Promise<Box[]> {
    const out: Box[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams([["metadata", `${CLOUD.key}:${CLOUD.value}`], ...extra.map(([k, v]) => ["metadata", `${k}:${v}`])]);
      if (cursor) query.set("cursor", cursor);
      const page: { machines: Box[]; nextCursor: string | null } = await api("GET", `/v1/machines?${query}`);
      out.push(...page.machines);
      cursor = page.nextCursor;
    } while (cursor);
    return out.filter((b) => !gone(b));
  }

  const snapshots = async () => (await api<{ snapshots: Saved[] }>("GET", "/v1/snapshots")).snapshots;

  /// The saved image, by id or by name, or else a template of that id: on
  /// Instabox both are what a new machine starts from. `locked` is the one
  /// size a create from a size-locked snapshot may name; any other size is
  /// made by creating it stopped and resizing before the first start.
  async function source(image: string): Promise<{ from: { snapshotId: string } | { templateId: string }; locked: Spec | null }> {
    const all = await snapshots();
    const saved = SNAPSHOT_ID.test(image) ? all.find((s) => s.id === image) : all.filter((s) => s.name === image && s.status === "ready").at(-1);
    if (!saved) return { from: SNAPSHOT_ID.test(image) ? { snapshotId: image } : { templateId: image }, locked: null };
    const spec = saved.defaultSpec;
    const locked = saved.sizeLocked && spec ? { vcpus: spec.vcpus, memMiB: spec.memMiB } : null;
    return { from: { snapshotId: saved.id }, locked };
  }

  /// Waits for an operation to finish, by Instabox's long poll.
  async function settled(op: Operation): Promise<Operation> {
    const deadline = Date.now() + upSeconds * 1000;
    while (op.state !== "succeeded" && op.state !== "failed") {
      if (Date.now() > deadline) throw new Error(`operation ${op.id} still ${op.state} after ${upSeconds}s`);
      op = await api<Operation>("GET", `/v1/operations/${op.id}?wait=25s`);
    }
    return op;
  }

  /// `noHistory` keeps the command, and so anything carried on its stdin,
  /// out of the machine's exec history.
  async function exec(id: string, argv: string[], opts: { stdin?: string; timeoutSeconds?: number } = {}): Promise<ExecResult> {
    const res = await api<{ exitCode: number; stdout?: string; stderr?: string }>("POST", `/v1/machines/${id}/exec`, {
      argv,
      ...(opts.stdin !== undefined && { stdin: opts.stdin }),
      ...(opts.timeoutSeconds && { timeoutSeconds: opts.timeoutSeconds }),
      noHistory: true,
    });
    return { exitCode: res.exitCode, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  }

  /// Publishes each file atomically so the boot helper cannot read a partial write.
  async function write(id: string, f: File) {
    const res = await exec(id, ["sh", "-c", 'p="$HOME/$1"; tmp="$p.$2"; mkdir -p "$(dirname "$p")" && umask 077 && cat > "$tmp" && mv "$tmp" "$p"', "sh", f.path, randomUUID()], {
      stdin: f.content,
    });
    if (res.exitCode !== 0) throw new Error(`writing ${f.path}: ${res.stderr.trim()}`);
  }

  /// Publishes wain-serve's port and records its URL in the metadata, which
  /// replaces the map whole, so `meta` is what the machine should carry.
  const restoreKey = (request: string | undefined, step: string): Record<string, string> => request ? { "Idempotency-Key": `${request}-${step}` } : {};

  async function publish(id: string, meta: Record<string, string>, request?: string) {
    const port = await api<{ url: string }>("POST", `/v1/machines/${id}/ports`, { port: plan.port, access: "public", name: "wain-serve" }, restoreKey(request, "port"));
    if (!port.url) throw new Error("public ports are not configured on this Instabox");
    await api("PATCH", `/v1/machines/${id}`, { metadata: { ...meta, [URL_KEY]: port.url.replace(/^http/, "ws") } });
  }

  /// After the answer has gone: waits for the machine, resizes it first where
  /// it was made stopped, then writes `files` and publishes the port. Instabox
  /// takes no files at create, and a port published before the machine runs
  /// has no guest behind it to check.
  function finish(id: string, op: Operation | null, meta: Record<string, string>, files: File[], respec: Spec | null, request?: string) {
    background(async () => {
      try {
        const created = op && await settled(op);
        if (created?.state === "failed") {
          console.error(`instabox ${id}: ${created.error?.code} ${created.error?.message}`);
          return;
        }
        let stopped = !!respec;
        if (request) {
          const box = await api<Box>("GET", `/v1/machines/${id}`);
          if (box.id !== id || box.metadata?.[CLOUD.key] !== CLOUD.value || box.metadata?.[TAG] !== meta[TAG] || box.metadata?.[URL_KEY]) return;
          stopped = box.state === "stopped" || box.state === "suspended";
          if (!stopped && box.state !== "running") return;
        }
        if (stopped) {
          if (respec) await api("PATCH", `/v1/machines/${id}`, respec, restoreKey(request, "resize"));
          const done = await settled(await api<Operation>("POST", `/v1/machines/${id}/start`, {}, restoreKey(request, "start")));
          if (done.state === "failed") {
            console.error(`instabox ${id}: start after restore: ${done.error?.code} ${done.error?.message}`);
            return;
          }
        }
        // A base build's machine is handed no files and serves nothing.
        if (!files.length) return;
        for (const f of files) await write(id, f);
        // The image waits for this mark before using either credential file.
        await write(id, { path: CREDENTIAL_OWNER, content: id });
        await publish(id, meta, request);
      } catch (e) {
        console.error(`instabox ${id}: setup failed`, e);
      }
    });
  }

  async function lookup(id: string): Promise<MachineLookup> {
    if (!MACHINE_ID.test(id)) return { kind: "unverified" };
    try {
      const b = await api<Box>("GET", `/v1/machines/${id}`);
      if (b?.id !== id) return { kind: "unverified" };
      if (b.state === "deleted") return { kind: "absent" };
      if (b.metadata?.[CLOUD.key] === CLOUD.value && !gone(b)) return { kind: "managed", machine: machine(b) };
      return { kind: "unverified" };
    } catch (e) {
      if (e instanceof ProviderError && e.status === 404) return { kind: "absent" };
      throw e;
    }
  }

  return {
    name: "instabox",

    async list() {
      return (await listCloud()).map(machine);
    },

    /// By id alone, never by name, and only a machine carrying Wain Cloud's
    /// metadata, so nothing this key made for anything else is touched.
    async get(id) {
      const result = await lookup(id);
      return result.kind === "managed" ? result.machine : null;
    },

    lookup,

    async tagged(tag) {
      const [b] = await listCloud([[TAG, tag]]);
      return b ? machine(b) : null;
    },

    /// `diskGiB` is left out: Instabox makes every disk at its size's own
    /// (20 GiB) and refuses any other at create, so a bot's starts there.
    async create(files, tag, options = {}) {
      const meta = tag ? { [CLOUD.key]: CLOUD.value, [TAG]: tag } : { [CLOUD.key]: CLOUD.value };
      const { from, locked } = await source(options.image ?? plan.image);
      const spec = options.spec;
      const respec = spec && locked && (spec.vcpus !== locked.vcpus || spec.memMiB !== locked.memMiB) ? spec : null;
      const restore = options.restore;
      if (restore) {
        if (!tag) throw new ProviderError(409, "restore_unverified", "Cloud could not verify the restore.");
        const matches = (await listCloud([[TAG, tag]])).filter((box) => box.metadata?.[TAG] === tag);
        if (matches.length > 1 || (matches[0] && !MACHINE_ID.test(matches[0].id)) ||
            (restore.providerId && matches[0]?.id !== restore.providerId)) {
          throw new ProviderError(409, "restore_unverified", "Cloud could not verify the restore.");
        }
        const existing = matches[0] && machine(matches[0]);
        if (existing) {
          if (!existing.url) {
            const operationId = existing.state === "starting" ? matches[0].operationId : null;
            const op = operationId ? await api<Operation>("GET", `/v1/operations/${encodeURIComponent(operationId)}`) : null;
            if (!op || op.machineId === existing.id) finish(existing.id, op, meta, files, respec, restore.request);
          }
          return existing;
        }
      }
      const sized = respec ? { desiredState: "stopped" } : spec;
      const body = { ...from, ...sized, metadata: meta, failFast: true };
      let op: Operation;
      try {
        op = await api<Operation>("POST", "/v1/machines", { ...body, autoSuspendAfterSeconds: plan.idleSeconds }, restoreKey(restore?.request, "create"));
      } catch (e) {
        // A free plan's idle pause is fixed, and any other value is refused
        // with no machine made: take the plan's own.
        if (!(e instanceof ProviderError && e.code === "spec_not_allowed") || (restore && !(e instanceof CreateRejected))) throw e;
        op = await api<Operation>("POST", "/v1/machines", body, restoreKey(restore?.request, "create-default"));
      }
      if (!op?.machineId || !MACHINE_ID.test(op.machineId)) throw new ProviderError(502, "machine_unverified", "Cloud could not confirm the new machine.");
      finish(op.machineId, op, meta, files, respec, restore?.request);
      return { id: op.machineId, state: "starting", url: null };
    },

    async pause(m) {
      if (m.state === "stopped" || m.state === "stopping") return m;
      // Suspend keeps memory too, so the next message wakes it in seconds.
      await api("POST", `/v1/machines/${m.id}/suspend`, {});
      return { ...m, state: "stopping" };
    },

    async stop(m) {
      if (m.state === "stopped" || m.state === "stopping") return m;
      await api("POST", `/v1/machines/${m.id}/stop`, {});
      return { ...m, state: "stopping" };
    },

    exec: (m, argv, opts) => exec(m.id, argv, opts),

    /// Start takes a stopped machine and a suspended one alike.
    async resume(m, requestId) {
      const headers = requestId ? { "Idempotency-Key": requestId } : undefined;
      const op = await api<Operation>("POST", `/v1/machines/${m.id}/start`, {}, headers).catch((e) => {
        if (e instanceof ProviderError && e.status >= 500 && e.code !== "instabox_unreachable") {
          throw new ProviderError(502, "instabox_start_unconfirmed", e.message);
        }
        throw e;
      });
      if (op?.machineId !== m.id || !op.id) {
        throw new ProviderError(502, "instabox_start_unconfirmed", "Cloud could not confirm the start operation.");
      }
      if (op.state === "failed") throw new StartRejected(502, op.error?.code ?? "start_failed", op.error?.message ?? "The provider could not start the machine.");
      return { ...m, state: "starting", startOperation: op.id };
    },

    async startStatus(m, id) {
      const op = await api<Operation>("GET", `/v1/operations/${encodeURIComponent(id)}`).catch((e) => {
        if (e instanceof ProviderError && e.status === 404) return null;
        throw e;
      });
      if (!op) return "pending";
      if (op.machineId !== m.id) throw new ProviderError(502, "instabox_start_unconfirmed", "Cloud could not verify the start operation.");
      if (op.state === "succeeded" && (m.state === "stopped" || m.state === "error") &&
          Date.parse(m.updatedAt ?? "") > Date.parse(op.updatedAt ?? "")) {
        return "inactive_after_start";
      }
      return op.state === "failed" || op.state === "succeeded" ? op.state : "pending";
    },

    async delete(m) {
      // Instabox refuses a delete whose confirm header does not name the machine.
      await api("DELETE", `/v1/machines/${m.id}`, undefined, { "X-Confirm-Delete": m.id });
    },

    async keepAwake(m) {
      const ttlSeconds = Math.min(Math.max(plan.idleSeconds, 30), 3600);
      await api("PUT", `/v1/machines/${m.id}/activity-leases/${LEASE}`, { ttlSeconds });
    },

    async snapshot(m, name, requestId) {
      // A suspended machine can't be saved (409): it is woken, and saved live
      // when asked again, which the sweep does while no snapshot exists.
      const now = (await api<{ state: string }>("GET", `/v1/machines/${m.id}`)).state;
      if (now === "suspended") await api("POST", `/v1/machines/${m.id}/start`, {});
      if (now !== "running" && now !== "stopped") return "saving";
      const headers = requestId ? { "Idempotency-Key": requestId } : undefined;
      const s = await api<{ status: "pending" | "ready" | "failed" }>("POST", `/v1/machines/${m.id}/snapshots`, { name }, headers);
      return s.status === "pending" ? "saving" : s.status;
    },

    async snapshotState(name) {
      const s = (await snapshots()).filter((s) => s.name === name).at(-1);
      if (!s) return null;
      return s.status === "ready" ? "ready" : s.status === "failed" ? "failed" : ("saving" satisfies SnapshotState);
    },

    async deleteSnapshot(name) {
      for (const s of (await snapshots()).filter((s) => s.name === name)) {
        await api("DELETE", `/v1/snapshots/${s.id}`, undefined, { "X-Confirm-Delete": s.id });
      }
    },

    async snapshotIds(name) {
      return (await snapshots()).filter((s) => s.name === name).map((s) => s.id);
    },

    async deleteSnapshotById(id) {
      if (!/^(sn|im)_[a-z2-7]+$/.test(id)) throw new ProviderError(409, "invalid_snapshot", "The recorded snapshot could not be verified.");
      await api("DELETE", `/v1/snapshots/${id}`, undefined, { "X-Confirm-Delete": id }).catch((e) => {
        if (!(e instanceof ProviderError && e.status === 404)) throw e;
      });
    },

    async resizeDisk(m, gib) {
      await api("PATCH", `/v1/machines/${m.id}`, { persistentDiskGiB: gib });
    },

    /// A running or paused machine is stopped, resized and started by one
    /// `resize` operation (`apply: restart`); a stopped one takes the size
    /// and is started.
    async resize(m, spec) {
      const size = { vcpus: spec.vcpus, memMiB: spec.memMiB };
      if (m.state === "stopped" && (await api<Box>("GET", `/v1/machines/${m.id}`)).state === "stopped") {
        await api("PATCH", `/v1/machines/${m.id}`, size);
        await api("POST", `/v1/machines/${m.id}/start`, {});
      } else {
        await api("PATCH", `/v1/machines/${m.id}`, { ...size, apply: "restart" });
      }
      return { ...m, state: "starting" };
    },

    /// The workspace's `allowedSpecs`, read at most every ten minutes.
    async sizes() {
      if (sizesRead && Date.now() - sizesRead.at < 600_000) return sizesRead.specs;
      const { orgs } = await api<{ orgs: { allowedSpecs?: Spec[] }[] }>("GET", "/v1/orgs");
      const specs = (orgs[0]?.allowedSpecs ?? []).map(({ vcpus, memMiB }) => ({ vcpus, memMiB }));
      sizesRead = { at: Date.now(), specs };
      return specs;
    },
  };
}
