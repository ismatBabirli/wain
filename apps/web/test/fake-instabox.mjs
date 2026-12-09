import { createServer } from "node:http";

/// A stand-in for Instabox's API (https://api.instabox.sh/v1/openapi.json),
/// enough for the Wain Cloud control plane. It refuses what the spec refuses —
/// an unknown body key, a missing key or Idempotency-Key, a delete without its
/// confirm header — so a call drifting from the spec fails here first.

const CREATE_KEYS = new Set([
  "acceptMinimumLease", "archiveSeconds", "autoSuspendAfterSeconds", "deleteAfterSeconds", "desiredState",
  "directSecrets", "env", "envSecrets", "failFast", "gpu", "guestUser", "imageId", "maxRunMinutes", "memMiB",
  "metadata", "model", "name", "networkPolicy", "orgId", "persistentDiskGiB", "pool", "queue", "rootDiskGiB",
  "secrets", "snapshotId", "templateId", "templateVersion", "vault", "vcpus",
]);
const PATCH_KEYS = new Set([
  "apply", "autoSuspendAfterSeconds", "cancelScheduled", "maxRunMinutes", "memMiB", "metadata", "name",
  "networkPolicy", "persistentDiskGiB", "rootDiskGiB", "vault", "vcpus",
]);
const START_KEYS = new Set(["acceptMinimumLease", "host", "memMiB", "queue", "rescue", "vault", "vcpus"]);
const SNAPSHOT_KEYS = new Set(["description", "forFork", "name", "rootOnly"]);
const PORT_KEYS = new Set(["access", "name", "port", "protocol", "rotateToken"]);
const EXEC_KEYS = new Set(["argv", "cmd", "cwd", "envs", "historyCommand", "noHistory", "secretEnvs", "stdin", "timeoutSeconds"]);
const LEASE_KEYS = new Set(["ttlSeconds"]);
const SNAPSHOT_NAME = /^(?!sn_|im_)[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LEASE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const alphabet = "abcdefghijklmnopqrstuvwxyz234567";

/// Starts the fake. `key` is the API key it accepts; `freePlan` refuses any
/// idle pause but the default, as Instabox's free plan does. Every call lands
/// in `calls`; each machine's `files` holds what exec wrote. Any other exec is
/// answered by the handler `onExec` sets, and refused without one.
export async function fakeInstabox({
  key,
  freePlan = false,
  templates = ["agent-browser"],
  allowedSpecs = [{ vcpus: 2, memMiB: 4096 }, { vcpus: 4, memMiB: 8192 }, { vcpus: 8, memMiB: 16384 }],
}) {
  const machines = new Map();
  const snapshots = new Map();
  const operations = new Map();
  const starts = new Map();
  const calls = [];
  let n = 0;
  let drops = 0;
  let onExec = null;
  const now = () => new Date().toISOString();
  // The counter's own digits end each id: the pattern alone repeats every 32
  // mints, and a repeated snapshot id replaced the image a later create needs.
  const mint = (prefix, len) => {
    n++;
    const tail = n.toString(32).replace(/./g, (d) => alphabet[parseInt(d, 32)]);
    let id = prefix;
    for (let i = 0; i < len - tail.length; i++) id += alphabet[(n * 7 + i * 5) % alphabet.length];
    return id + tail;
  };

  function add(fields) {
    const id = mint("m_", 26);
    const m = {
      id,
      name: `box-${String(n).padStart(8, "0")}`,
      state: "creating",
      desiredState: "running",
      metadata: {},
      autoSuspendAfterSeconds: 1800,
      ports: new Map(),
      files: new Map(),
      leases: new Map(),
      ...fields,
    };
    machines.set(id, m);
    return m;
  }

  function operation(machineId, type) {
    const op = { id: mint("op_", 26), machineId, type, state: "queued", error: null, createdAt: now(), updatedAt: now() };
    operations.set(op.id, op);
    return op;
  }

  const view = ({ ports, files, leases, ...m }) => m;
  const ok = (res, status, body) => {
    if (body === undefined) {
      res.writeHead(status);
      return res.end();
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (res, status, code, message = code) =>
    ok(res, status, { error: { code, message, requestId: "req_fake", retryable: false, operationId: null } });
  const unknown = (body, allowed) => Object.keys(body ?? {}).find((k) => !allowed.has(k));

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://instabox");
    const path = url.pathname;
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      return fail(res, 400, "bad_request", "invalid json");
    }
    const call = { method: req.method, path, query: url.search, body, headers: req.headers };
    calls.push(call);
    res.on("finish", () => (call.status = res.statusCode));
    if (drops > 0) {
      drops--;
      return req.socket.destroy();
    }
    if (req.headers["x-api-key"] !== key) return fail(res, 401, "invalid_key");
    const keyed = !!req.headers["idempotency-key"];

    if (path === "/v1/machines" && req.method === "GET") {
      const bad = [...url.searchParams.keys()].find((k) => !["cursor", "limit", "metadata"].includes(k));
      if (bad) return fail(res, 400, "bad_request", bad);
      const terms = url.searchParams.getAll("metadata").map((t) => [t.slice(0, t.indexOf(":")), t.slice(t.indexOf(":") + 1)]);
      const all = [...machines.values()].filter((m) => terms.every(([k, v]) => m.metadata[k] === v));
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const page = all.slice(start, start + 2);
      const more = start + 2 < all.length;
      return ok(res, 200, { machines: page.map(view), nextCursor: more ? String(start + 2) : null });
    }

    if (path === "/v1/machines" && req.method === "POST") {
      if (!keyed) return fail(res, 400, "bad_request", "Idempotency-Key required");
      const bad = unknown(body, CREATE_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      if (body.snapshotId && body.templateId) return fail(res, 400, "bad_request", "one of templateId and snapshotId");
      if (body.snapshotId && !snapshots.has(body.snapshotId)) return fail(res, 404, "not_found");
      if (body.templateId && !templates.includes(body.templateId)) return fail(res, 404, "not_found");
      const idle = body.autoSuspendAfterSeconds;
      if (idle !== undefined && freePlan && idle !== 1800) return fail(res, 403, "spec_not_allowed");
      const locked = body.snapshotId && snapshots.get(body.snapshotId).sizeLocked ? snapshots.get(body.snapshotId).defaultSpec : null;
      const named = body.vcpus !== undefined || body.memMiB !== undefined;
      if (locked && named && (body.vcpus !== locked.vcpus || body.memMiB !== locked.memMiB)) return fail(res, 400, "spec_not_allowed");
      const m = add({ metadata: body.metadata ?? {}, autoSuspendAfterSeconds: idle ?? 1800, snapshot: body.snapshotId, template: body.templateId });
      m.spec = named ? { vcpus: body.vcpus, memMiB: body.memMiB } : (locked ?? { vcpus: 4, memMiB: 8192 });
      m.desiredState = body.desiredState ?? "running";
      return ok(res, 202, operation(m.id, "create"));
    }

    if (path === "/v1/orgs" && req.method === "GET") {
      return ok(res, 200, { orgs: [{ id: "org_fake", name: "fake", tier: "pro", kind: "workspace", allowedSpecs }] });
    }

    const sd = path.match(/^\/v1\/snapshots\/(sn_[a-z2-7]+)$/);
    if (sd && req.method === "DELETE") {
      if (req.headers["x-confirm-delete"] !== sd[1]) return fail(res, 409, "delete_confirmation_required");
      if (!snapshots.delete(sd[1])) return fail(res, 404, "not_found");
      return ok(res, 200, { deleted: true });
    }

    if (path === "/v1/snapshots" && req.method === "GET") {
      return ok(res, 200, { snapshots: [...snapshots.values()] });
    }

    const o = path.match(/^\/v1\/operations\/(op_[a-z2-7]+)$/);
    if (o && req.method === "GET") {
      const op = operations.get(o[1]);
      if (!op) return fail(res, 404, "not_found");
      // A long poll ends the operation, so a wait finishes.
      if (url.searchParams.has("wait") && op.state !== "succeeded" && op.state !== "failed") {
        op.state = "succeeded";
        op.updatedAt = now();
        const m = machines.get(op.machineId);
        if (m && op.type === "create") m.state = m.desiredState === "stopped" ? "stopped" : "running";
        if (m && (op.type === "start" || op.type === "resume")) m.state = "running";
        if (m && op.type === "stop") m.state = "stopped";
      }
      return ok(res, 200, { ...op, machine: machines.has(op.machineId) ? view(machines.get(op.machineId)) : undefined });
    }

    const r = path.match(/^\/v1\/machines\/([^/]+)(?:\/(start|stop|suspend|snapshots|ports|exec|activity-leases)(?:\/([^/]+))?)?$/);
    const m = r && [...machines.values()].find((m) => m.id === r[1] || m.name === r[1]);
    if (!m || m.state === "deleted") return fail(res, 404, "not_found");
    const action = r[2];

    if (!action && req.method === "GET") return ok(res, 200, view(m));
    if (!action && req.method === "PATCH") {
      if (!keyed) return fail(res, 400, "bad_request", "Idempotency-Key required");
      const bad = unknown(body, PATCH_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      if (body.metadata) m.metadata = { ...body.metadata };
      if (body.persistentDiskGiB !== undefined) {
        if (freePlan) return fail(res, 403, "spec_not_allowed", "a free machine's disk is fixed");
        m.diskGiB = body.persistentDiskGiB;
      }
      if (body.apply !== undefined && body.apply !== "restart") return fail(res, 400, "bad_request", "apply takes restart");
      if (body.vcpus !== undefined || body.memMiB !== undefined) {
        // A running or paused machine resizes only by one restarting operation.
        if (m.state !== "stopped" && body.apply !== "restart") return fail(res, 409, "machine_not_stopped");
        m.spec = { vcpus: body.vcpus, memMiB: body.memMiB };
        if (m.state !== "stopped") {
          m.state = "starting";
          const op = operation(m.id, "resize");
          return ok(res, 202, op);
        }
      }
      return ok(res, 200, view(m));
    }
    if (!action && req.method === "DELETE") {
      if (!keyed) return fail(res, 400, "bad_request", "Idempotency-Key required");
      const confirm = req.headers["x-confirm-delete"];
      if (confirm !== m.id && confirm !== m.name) return fail(res, 409, "delete_confirmation_required");
      // Deleting until a later read; the list still shows it meanwhile.
      m.state = "deleting";
      const op = operation(m.id, "delete");
      setImmediate(() => (m.state = "deleted"));
      return ok(res, 202, op);
    }
    if (action === "ports" && req.method === "POST") {
      const bad = unknown(body, PORT_KEYS);
      if (bad || typeof body?.port !== "number") return fail(res, 400, "unknown_field", bad);
      const port = m.ports.get(body.port) ?? {
        id: mint("pp_", 10), machineId: m.id, port: body.port, name: body.name ?? "",
        url: `https://${body.port}-${m.name}.instabox.test`, access: body.access ?? "public", createdAt: now(),
      };
      const fresh = !m.ports.has(body.port);
      m.ports.set(body.port, port);
      return ok(res, fresh ? 201 : 200, port);
    }
    if (action === "exec" && req.method === "POST") {
      const bad = unknown(body, EXEC_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      if (m.state !== "running") return fail(res, 409, "machine_not_running");
      // The file writer this provider sends, read back as the shell would run it.
      const [, , script, , rel] = body.argv ?? [];
      const done = { stdout: "", stderr: "", exitCode: 0, timedOut: false, truncated: false };
      if (!script?.includes('cat > "$tmp"') || typeof rel !== "string") {
        return onExec ? ok(res, 200, { ...done, ...onExec(m, body) }) : fail(res, 400, "bad_request", "unexpected command");
      }
      m.files.set(rel, body.stdin ?? "");
      return ok(res, 200, done);
    }
    if (action === "activity-leases" && req.method === "PUT") {
      const bad = unknown(body, LEASE_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      if (!LEASE_ID.test(r[3] ?? "")) return fail(res, 400, "bad_request", "lease id");
      const lease = { id: r[3], machineId: m.id, expiresAt: new Date(Date.now() + (body?.ttlSeconds || 300) * 1000).toISOString() };
      m.leases.set(r[3], lease);
      return ok(res, 200, lease);
    }
    if (req.method !== "POST") return fail(res, 405, "bad_request");
    if (!keyed) return fail(res, 400, "bad_request", "Idempotency-Key required");

    if (action === "suspend") {
      if (unknown(body, new Set())) return fail(res, 400, "unknown_field");
      if (m.state !== "running") return fail(res, 409, "operation_conflict");
      m.state = "suspending";
      return ok(res, 202, operation(m.id, "suspend"));
    }
    if (action === "stop") {
      if (unknown(body, new Set())) return fail(res, 400, "unknown_field");
      if (m.state !== "running" && m.state !== "suspended") return fail(res, 409, "operation_conflict");
      m.state = "stopping";
      return ok(res, 202, operation(m.id, "stop"));
    }
    if (action === "start") {
      const bad = unknown(body, START_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      const key = `${m.id}:${req.headers["idempotency-key"]}`;
      const started = starts.get(key);
      if (started) return ok(res, 202, started);
      if (m.state !== "stopped" && m.state !== "suspended") return fail(res, 409, "operation_conflict");
      m.state = m.state === "suspended" ? "resuming" : "starting";
      const op = operation(m.id, m.state === "resuming" ? "resume" : "start");
      starts.set(key, op);
      return ok(res, 202, op);
    }
    if (action === "snapshots") {
      const bad = unknown(body, SNAPSHOT_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      if (!SNAPSHOT_NAME.test(body?.name ?? "")) return fail(res, 400, "bad_request", "invalid name");
      if (m.state === "suspended") return fail(res, 409, "operation_conflict", "machine is suspended; resume it, then save the snapshot");
      const s = {
        id: mint("sn_", 26), name: body.name, orgId: "org_fake", sourceMachineId: m.id, sourceSnapshotSeq: 1,
        template: { id: "agent-browser" }, rootSizeBytes: 0, createdAt: now(),
        status: m.state === "running" ? "pending" : "ready",
      };
      snapshots.set(s.id, s);
      return ok(res, m.state === "running" ? 202 : 201, s);
    }
    return fail(res, 404, "not_found");
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    machines,
    snapshots,
    calls,
    /// A ready snapshot of this org, as one saved earlier; `locked` makes it
    /// size-locked to that spec, as every snapshot saved today is.
    addSnapshot(name, locked) {
      const s = { id: mint("sn_", 26), name, orgId: "org_fake", status: "ready", createdAt: now() };
      if (locked) Object.assign(s, { sizeLocked: true, defaultSpec: { ...locked, persistentDiskGiB: 20 } });
      snapshots.set(s.id, s);
      return s;
    },
    /// Hangs up on the next call without answering, the way a refused
    /// connection or a dropped socket looks to fetch.
    dropNext: () => drops++,
    /// `(machine, body) => ({stdout?, stderr?, exitCode?})` for an exec that
    /// isn't the file writer.
    onExec: (handler) => (onExec = handler),
    close: () => new Promise((r) => server.close(r)),
  };
}

// `stopped` is a pause, as the plane says it; `off` is Instabox's own stopped.
const STATES = { starting: "starting", running: "running", stopped: "suspended", suspended: "suspended", off: "stopped" };

/// The contract's harness: Instabox's provider behind this fake, the saved
/// image already there, background work run on `settle`.
export async function openInstabox({ instaboxProvider, plan, ...opts }) {
  const box = await fakeInstabox({ key: "ibk_test", ...opts });
  box.addSnapshot(plan.image);
  const pending = [];
  const provider = instaboxProvider({
    apiKey: "ibk_test",
    apiUrl: box.url,
    plan,
    background: (task) => pending.push(task()),
  });
  return {
    box,
    provider,
    setState: (id, state) => (box.machines.get(id).state = STATES[state]),
    settle: async () => {
      while (pending.length) await pending.shift();
    },
    close: () => box.close(),
  };
}
