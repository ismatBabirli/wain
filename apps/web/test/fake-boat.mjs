import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

/// A stand-in for Boat's API (https://docs.boat.dev/openapi/boat-v1.yaml) and
/// its OAuth server, enough for Your Boat. It refuses what Boat refuses — an
/// unknown body key, a bad label, a delete without its confirm header, a call
/// outside a token's scopes, a reused refresh token — so a call drifting from
/// Boat's docs fails here first.

const CREATE_KEYS = new Set([
  "count", "env", "environment", "failFast", "files", "from", "hostedPorts", "keepFiles", "labels", "monitoring",
  "name", "network", "noEnv", "org", "setupScript", "snapshots", "teamId", "ttlSeconds", "type", "visibility",
]);
const PATCH_KEYS = new Set(["extendOnly", "labels", "name", "subdomain", "ttlSeconds"]);
const RESUME_KEYS = new Set(["env", "environment", "failFast", "keepFiles", "noEnv", "ttlSeconds", "type"]);
const STOP_KEYS = new Set(["force"]);
const HOST_KEYS = new Set(["localhost", "port", "public", "title"]);
const PORT_KEYS = new Set(["port", "public", "localhost", "title"]);
const FILE_KEYS = new Set(["path", "content", "encoding"]);
const LABEL_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/;
const TYPES = ["small", "default", "large", "xlarge"];
const RUNNING = new Set(["ready", "idle", "running"]);
const ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

export const SCOPES = [
  "account.read", "sandbox.read", "sandbox.create", "sandbox.resume", "sandbox.update", "sandbox.stop",
  "sandbox.delete-own", "host",
];

/// Starts the fake. `keys` are the API keys it takes, each with every scope,
/// and `users` the account a key belongs to where it isn't `user`'s; `client`
/// is the one OAuth app registered. Every call lands in `calls`.
export async function fakeBoat({
  keys = ["boat_test_key"],
  users = {},
  client = { id: "boatapp_wain", secret: "boatsecret_wain", redirectUri: null },
  user = { id: "usr_1", login: "ada", displayName: "Ada", email: "ada@example.com", accountStatus: "active" },
  shares = [],
  machineTypes = [
    { type: "small", available: true, reason: null },
    { type: "default", available: true, reason: null },
    { type: "large", available: true, reason: null },
    { type: "xlarge", available: false, reason: "needs a larger plan" },
  ],
  autoStart = true,
} = {}) {
  const sandboxes = new Map();
  const shared = new Set(shares);
  const calls = [];
  /// Bearer → { scopes: Set | null, refresh?: string, expiresAt?: number }.
  const credentials = new Map(keys.map((k) => [k, { scopes: null, user: users[k] ?? user }]));
  /// Refresh token → { scopes, access, usedAt?, next? }.
  const refreshTokens = new Map();
  const codes = new Map();
  const oauth = { deny: false, untick: [], refreshes: 0, disconnected: false };
  const refusals = [];
  let n = 0;
  let drops = 0;

  const mintId = () => {
    n++;
    let id = "bx_";
    for (let i = 0; i < 8; i++) id += ID_ALPHABET[(n * 7 + i * 3) % ID_ALPHABET.length];
    return id;
  };
  const view = ({ files, hosted, dataExpired, ...s }) => s;
  const json = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (res, status, code, message = code) =>
    json(res, status, { ok: false, code, message, error: { code, message, status } });
  const oauthFail = (res, status, error) => json(res, status, { error, error_description: error });
  const unknown = (body, allowed) => Object.keys(body ?? {}).find((k) => !allowed.has(k));

  function badLabels(labels) {
    if (labels === undefined) return null;
    const entries = Object.entries(labels ?? {});
    if (entries.length > 20) return "too many labels";
    return entries.find(([k, v]) => !LABEL_KEY.test(k) || typeof v !== "string")?.[0] ?? null;
  }

  function issue(scopes) {
    const access = `boat_${randomBytes(12).toString("hex")}`;
    const refresh = `boatrt_${randomBytes(12).toString("hex")}`;
    credentials.set(access, { scopes, refresh, expiresAt: Date.now() + 3600_000, user });
    refreshTokens.set(refresh, { scopes, access });
    return { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope: [...scopes].join(" ") };
  }

  function disconnect() {
    oauth.disconnected = true;
    for (const [k, c] of credentials) if (c.refresh) credentials.delete(k);
    refreshTokens.clear();
  }

  async function oauthRoute(req, res, url, raw) {
    const path = url.pathname.slice("/api/boat/oauth2".length);
    if (path === "/authorize" && req.method === "GET") {
      const q = url.searchParams;
      if (q.get("client_id") !== client.id) return oauthFail(res, 400, "invalid_client");
      if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) {
        return oauthFail(res, 400, "invalid_request");
      }
      const redirect = q.get("redirect_uri");
      if (client.redirectUri && redirect !== client.redirectUri) return oauthFail(res, 400, "invalid_request");
      const back = new URL(redirect);
      back.searchParams.set("state", q.get("state") ?? "");
      back.searchParams.set("iss", "https://boat.dev");
      if (oauth.deny) {
        back.searchParams.set("error", "access_denied");
      } else {
        const asked = (q.get("scope") ?? "").split(" ").filter(Boolean);
        const code = `code_${randomBytes(8).toString("hex")}`;
        codes.set(code, { challenge: q.get("code_challenge"), redirect, scopes: new Set(asked.filter((s) => !oauth.untick.includes(s))) });
        back.searchParams.set("code", code);
      }
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }
    if (req.method !== "POST") return oauthFail(res, 405, "invalid_request");
    if (!(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) {
      return oauthFail(res, 400, "invalid_request");
    }
    const form = new URLSearchParams(raw);
    if (path === "/revoke") {
      const r = refreshTokens.get(form.get("token") ?? "");
      if (r) {
        credentials.delete(r.access);
        refreshTokens.delete(form.get("token"));
      }
      return json(res, 200, {});
    }
    if (path !== "/token") return oauthFail(res, 404, "not_found");
    if (form.get("client_id") !== client.id || form.get("client_secret") !== client.secret) return oauthFail(res, 401, "invalid_client");
    if (form.get("grant_type") === "authorization_code") {
      const c = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!c || c.redirect !== form.get("redirect_uri") || c.challenge !== challenge) return oauthFail(res, 400, "invalid_grant");
      oauth.disconnected = false;
      return json(res, 200, issue(c.scopes));
    }
    if (form.get("grant_type") === "refresh_token") {
      const token = form.get("refresh_token") ?? "";
      const r = refreshTokens.get(token);
      if (!r) return oauthFail(res, 400, "invalid_grant");
      if (r.usedAt) {
        // The same request again within a minute gets the same answer; after
        // that the old token is a leak, and the product is disconnected.
        if (Date.now() - r.usedAt < 60_000 && !oauth.strictReuse) return json(res, 200, r.next);
        disconnect();
        return oauthFail(res, 400, "invalid_grant");
      }
      oauth.refreshes++;
      credentials.delete(r.access);
      r.usedAt = Date.now();
      r.next = issue(r.scopes);
      return json(res, 200, r.next);
    }
    return oauthFail(res, 400, "unsupported_grant_type");
  }

  /// The scope each call needs from an OAuth token. API keys here hold all.
  function scopeFor(method, path) {
    if (path === "/me" || path === "/limits") return "account.read";
    if (path === "/sandboxes") return method === "POST" ? "sandbox.create" : "sandbox.read";
    const action = path.split("/")[3];
    if (!action) return { GET: "sandbox.read", PATCH: "sandbox.update", DELETE: "sandbox.delete-own" }[method];
    return { stop: "sandbox.stop", resume: "sandbox.resume", host: "host" }[action];
  }

  function takeRefusal(op) {
    const i = refusals.findIndex((r) => r.op === op);
    return i < 0 ? null : refusals.splice(i, 1)[0];
  }

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://boat");
    const call = { method: req.method, path: url.pathname, query: url.search, raw, headers: req.headers };
    calls.push(call);
    res.on("finish", () => (call.status = res.statusCode));
    if (drops > 0) {
      drops--;
      return req.socket.destroy();
    }
    if (url.pathname.startsWith("/api/boat/oauth2/")) return oauthRoute(req, res, url, raw);
    if (!url.pathname.startsWith("/api/v1/")) return fail(res, 404, "not_found");
    const path = url.pathname.slice("/api/v1".length);
    let body;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      return fail(res, 400, "invalid_json");
    }
    call.body = body;

    const auth = req.headers.authorization ?? "";
    const cred = auth.startsWith("Bearer ") ? credentials.get(auth.slice(7)) : undefined;
    if (!cred) return fail(res, 401, "unauthorized", "Missing or invalid credentials.");
    if (cred.expiresAt && cred.expiresAt < Date.now()) return fail(res, 401, "unauthorized", "Token expired.");
    const scope = scopeFor(req.method, path);
    if (cred.scopes && scope && !cred.scopes.has(scope)) return fail(res, 403, "api_key_action_forbidden", `Needs ${scope}.`);
    if (oauth.orgRequired && path.startsWith("/sandboxes")) return fail(res, 400, "org_required", "Name an organization.");

    if (path === "/me" && req.method === "GET") return json(res, 200, { ok: true, user: cred.user });
    if (path === "/limits" && req.method === "GET") return json(res, 200, { ok: true, type: "limits.info", machineTypes });

    if (path === "/sandboxes" && req.method === "GET") {
      const bad = [...url.searchParams.keys()].find((k) => !["label", "limit", "cursor", "state"].includes(k));
      if (bad) return fail(res, 400, "invalid_query", bad);
      const terms = url.searchParams.getAll("label").map((t) => [t.slice(0, t.indexOf("=")), t.slice(t.indexOf("=") + 1)]);
      const all = [...sandboxes.values()].filter((s) => terms.every(([k, v]) => s.labels[k] === v));
      // Pages of two, so a caller that reads one page alone is caught.
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const more = start + 2 < all.length;
      return json(res, 200, { ok: true, sandboxes: all.slice(start, start + 2).map(view), pageInfo: { hasMore: more, nextCursor: more ? String(start + 2) : null } });
    }

    if (path === "/sandboxes" && req.method === "POST") {
      const bad = unknown(body, CREATE_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      const refused = takeRefusal("create");
      if (refused) return fail(res, refused.status, refused.code, refused.message);
      if (!shared.has(body.from)) return fail(res, 404, "not_found", "No such snapshot.");
      if (body.type !== undefined && !TYPES.includes(body.type)) return fail(res, 400, "invalid_type");
      const blocked = machineTypes.find((t) => t.type === (body.type ?? "default") && !t.available);
      if (blocked) return fail(res, 403, "machine_class_plan_required", blocked.reason);
      const badLabel = badLabels(body.labels);
      if (badLabel) return fail(res, 400, "invalid_label", badLabel);
      if (body.ttlSeconds != null && (body.ttlSeconds < 1 || body.ttlSeconds > 2592000)) return fail(res, 400, "invalid_ttl");
      const files = body.files ?? [];
      if (files.length > 32 || files.some((f) => unknown(f, FILE_KEYS) || typeof f.path !== "string" || typeof f.content !== "string")) {
        return fail(res, 400, "invalid_files");
      }
      const ports = body.hostedPorts ?? [];
      if (ports.some((p) => unknown(p, PORT_KEYS) || typeof p.port !== "number")) return fail(res, 400, "invalid_hosted_ports");
      const key = req.headers["idempotency-key"];
      const again = key && [...sandboxes.values()].find((s) => s.idempotencyKey === key);
      const id = again?.id ?? mintId();
      const s = again ?? {
        id,
        state: "provisioning",
        type: body.type ?? "default",
        labels: { ...(body.labels ?? {}) },
        subdomain: `${id.slice(3)}-wain`,
        ttlSeconds: body.ttlSeconds ?? 3600,
        expiresAt: Date.now() + (body.ttlSeconds ?? 3600) * 1000,
        noEnv: !!body.noEnv,
        from: body.from,
        idempotencyKey: key,
        files: new Map(files.map((f) => [f.path, f.content])),
        hosted: new Map(),
      };
      sandboxes.set(id, s);
      // A create's localhost relay never starts; only a host on the running
      // machine brings it up, which is why the provider hosts again.
      for (const p of ports) s.hosted.set(p.port, { ...p, relay: false });
      const hostedPorts = ports.map((p) => ({ port: p.port, url: `https://${s.subdomain}-${p.port}.on.boat.dev`, error: null, message: null }));
      return json(res, 202, { ok: true, status: "provisioning", ttlSeconds: s.ttlSeconds, sandbox: view(s), hostedPorts });
    }

    const r = path.match(/^\/sandboxes\/([^/]+)(?:\/(stop|resume|host))?$/);
    const s = r && sandboxes.get(r[1]);
    if (!s) return fail(res, 404, "not_found", "Sandbox not found.");
    const action = r[2];

    if (!action && req.method === "GET") {
      if (autoStart && ["provisioning", "starting"].includes(s.state)) s.state = "ready";
      const out = view(s);
      if (s.state === "cancelled") sandboxes.delete(s.id);
      return json(res, 200, { ok: true, sandbox: out });
    }
    if (!action && req.method === "PATCH") {
      const bad = unknown(body, PATCH_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      if (body.ttlSeconds != null) {
        const at = Date.now() + body.ttlSeconds * 1000;
        if (!body.extendOnly || at > s.expiresAt) {
          s.expiresAt = at;
          s.ttlSeconds = body.ttlSeconds;
        }
      }
      if (body.labels) s.labels = { ...body.labels };
      return json(res, 200, { ok: true, sandbox: view(s) });
    }
    if (!action && req.method === "DELETE") {
      if (req.headers["x-ascii-confirm-delete"] !== s.id) return fail(res, 400, "confirmation_required", "Confirm the delete.");
      sandboxes.delete(s.id);
      return json(res, 200, { ok: true, deleted: true });
    }
    if (req.method !== "POST") return fail(res, 405, "method_not_allowed");

    if (action === "stop") {
      const bad = unknown(body, STOP_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      if (s.state === "archived") return json(res, 200, { ok: true, sandbox: view(s) });
      s.state = "archiving";
      for (const p of s.hosted.values()) p.relay = false;
      setImmediate(() => s.state === "archiving" && (s.state = "archived"));
      return json(res, 202, { ok: true, sandbox: view(s) });
    }
    if (action === "resume") {
      const bad = unknown(body, RESUME_KEYS);
      if (bad) return fail(res, 400, "unknown_field", bad);
      const refused = takeRefusal("resume");
      if (refused) return fail(res, refused.status, refused.code, refused.message);
      if (s.dataExpired) return fail(res, 409, "snapshot_data_expired", "This sandbox's disk is gone.");
      if (s.state !== "archived") return fail(res, 409, "invalid_state", `Sandbox is ${s.state}.`);
      s.state = "starting";
      if (body.ttlSeconds) s.expiresAt = Date.now() + body.ttlSeconds * 1000;
      return json(res, 202, { ok: true, sandbox: view(s) });
    }
    if (action === "host") {
      const bad = unknown(body, HOST_KEYS);
      if (bad || typeof body?.port !== "number") return fail(res, 400, "unknown_field", bad);
      if (!RUNNING.has(s.state)) return fail(res, 409, "sandbox_not_running");
      s.hosted.set(body.port, { ...body, relay: true });
      return json(res, 200, { ok: true, port: body.port, url: `https://${s.subdomain}-${body.port}.on.boat.dev` });
    }
    return fail(res, 404, "not_found");
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    apiUrl: `${origin}/api/v1`,
    oauthUrl: `${origin}/api/boat/oauth2`,
    sandboxes,
    calls,
    oauth,
    user,
    machineTypes,
    addShare: (code) => shared.add(code),
    /// Moves a sandbox as Boat would: `running`, `stopped`, `starting`, `error`.
    set(id, state) {
      sandboxes.get(id).state = { running: "ready", stopped: "archived", starting: "provisioning", error: "error" }[state] ?? state;
    },
    /// The next `op` (`create` or `resume`) is refused with Boat's own answer.
    refuseNext: (op, status, code, message = code) => refusals.push({ op, status, code, message }),
    /// Boat stops taking a credential, as a revoked key or an ended sign-in.
    revoke: (credential) => credentials.delete(credential),
    /// An access token runs out, as an hour passing would.
    expire(credential) {
      const c = credentials.get(credential);
      if (c) c.expiresAt = Date.now() - 1;
    },
    /// Hangs up on the next call without answering.
    dropNext: () => drops++,
    close: () => new Promise((r) => server.close(r)),
  };
}

/// The contract's harness: Boat's provider behind this fake, with Wain's
/// image shared, background work run on `settle`.
export async function openBoat({ boatProvider, plan, ...opts }) {
  const boat = await fakeBoat(opts);
  boat.addShare(plan.image);
  const pending = [];
  const provider = boatProvider({
    apiUrl: boat.apiUrl,
    credential: "boat_test_key",
    plan,
    background: (task) => pending.push(task()),
  });
  return {
    boat,
    provider,
    setState: (id, state) => boat.set(id, state),
    settle: async () => {
      while (pending.length) await pending.shift();
    },
    close: () => boat.close(),
  };
}
