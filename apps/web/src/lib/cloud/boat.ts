import { randomUUID } from "node:crypto";
import { type Machine, type MachineLookup, type Plan, type Provider, ProviderError, type Spec, type State } from "./provider.ts";

/// Your Boat (#260): a user's own Boat account as a Wain Cloud provider. One
/// sandbox per task, labelled `wain=cloud` and listed by that label, so nothing
/// here keeps state. Calls checked against Boat's OpenAPI file
/// (https://docs.boat.dev/openapi/boat-v1.yaml). The credential is a Boat API
/// key or an OAuth access token; neither is put in an error or a log line.

export const BOAT_API = "https://boat.dev/api/v1";
export const BOAT_OAUTH = "https://boat.dev/api/boat/oauth2";

/// A sandbox as Boat answers it. Only the fields Wain reads.
type Sandbox = { id: string; state?: string; labels?: Record<string, string> | null; subdomain?: string | null };

const LABEL = { key: "wain", value: "cloud" };
/// Carries `create`'s tag.
const TAG = "wain-tag";
const SANDBOX_ID = /^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/;

const STATES: Record<string, State> = {
  init: "starting",
  provisioning: "starting",
  provisioned: "starting",
  cloning: "starting",
  ready: "running",
  idle: "running",
  running: "running",
  archiving: "stopping",
  archived: "stopped",
  error: "error",
};
const stateOf = (state: string | undefined): State => STATES[state ?? ""] ?? "starting";
/// A create or fork that got no machine: Boat reports it once, then forgets it.
const gone = (s: Sandbox) => s.state === "cancelled";

/// Boat's sizes that match Cloud's three. `xlarge` has no Cloud match.
const TYPES = [
  { type: "small", vcpus: 2, memMiB: 4096 },
  { type: "default", vcpus: 4, memMiB: 8192 },
  { type: "large", vcpus: 8, memMiB: 16384 },
] as const;

const typeOf = (spec: Spec) => TYPES.find((t) => t.vcpus === spec.vcpus && t.memMiB === spec.memMiB)?.type;

/// Boat refused the credential itself: revoked, expired, or an ended sign-in.
export const CREDENTIAL_REFUSED = "credential_refused";
/// Boat out of reach or failing. Says nothing about the credential.
export const UNREACHABLE = "boat_unreachable";

/// One Boat call. A refused credential is a 401 `credential_refused`; a
/// network failure or a 5xx without Boat's own code is a 502
/// `boat_unreachable`; any other refusal keeps Boat's status, code and line.
export async function boatCall<T>(
  apiUrl: string,
  credential: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${credential}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(45_000),
  }).catch(() => null);
  if (!res) throw new ProviderError(502, UNREACHABLE, "Couldn't reach Boat.");
  const json = await res.json().catch(() => ({}));
  if (res.ok) return json as T;
  const code: string | undefined = json?.code ?? json?.error?.code;
  const message: string = json?.message ?? json?.error?.message ?? res.statusText;
  if (res.status === 401 || code === "api_key_expired") throw new ProviderError(401, CREDENTIAL_REFUSED, message);
  if (res.status >= 500 && !code) throw new ProviderError(502, UNREACHABLE, "Couldn't reach Boat.");
  throw new ProviderError(res.status, code ?? `http_${res.status}`, message);
}

export type BoatConfig = {
  apiUrl: string;
  credential: string;
  plan: Plan;
  /// Runs work after the answer has gone (Next's `after`): hosting the serve port.
  background: (task: () => Promise<void>) => void;
  /// Called once Boat refuses the credential, so its connection notes it.
  onRefused?: () => Promise<void>;
  /// Where a machine's hosted port answers, `{subdomain}` and `{port}` filled
  /// in. Boat's own unless a fake Boat on this machine stands in.
  portUrl?: string;
};

export const BOAT_PORT_URL = "wss://{subdomain}-{port}.on.boat.dev";

const NO_SAVE = "Tasks on your Boat aren't saved: Boat keeps a stopped machine's disk.";

export function boatProvider({ apiUrl, credential, plan, background, onRefused, portUrl = BOAT_PORT_URL }: BoatConfig): Provider {
  async function boat<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    try {
      return await boatCall<T>(apiUrl, credential, method, path, body, headers);
    } catch (e) {
      if (e instanceof ProviderError && e.code === CREDENTIAL_REFUSED) await onRefused?.();
      throw e;
    }
  }

  const url = (subdomain: string | null | undefined) =>
    subdomain ? portUrl.replace("{subdomain}", subdomain).replace("{port}", String(plan.port)) : null;
  const machine = (s: Sandbox): Machine => ({ id: s.id, state: stateOf(s.state), url: url(s.subdomain) });
  const ours = (s: Sandbox) => s.labels?.[LABEL.key] === LABEL.value && !gone(s);

  async function listOurs(extra: [string, string][] = []): Promise<Sandbox[]> {
    const out: Sandbox[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams([["label", `${LABEL.key}=${LABEL.value}`], ...extra.map(([k, v]) => ["label", `${k}=${v}`]), ["limit", "200"]]);
      if (cursor) query.set("cursor", cursor);
      const page: { sandboxes: Sandbox[]; pageInfo?: { hasMore?: boolean; nextCursor?: string | null } } = await boat("GET", `/sandboxes?${query}`);
      out.push(...page.sandboxes);
      cursor = page.pageInfo?.hasMore ? (page.pageInfo.nextCursor ?? null) : null;
    } while (cursor);
    return out.filter(ours);
  }

  const hostedPort = { port: plan.port, public: true, localhost: true };

  /// Hosts wain-serve's port once the sandbox runs, after the answer has gone.
  /// wain-serve listens on localhost, and a create's localhost relay never
  /// starts, so the URL answers 502 until the port is hosted again on the
  /// running machine. Boat keeps a hosted port across a resume, so there it
  /// is only a repair.
  function hostWhenUp(id: string) {
    background(async () => {
      try {
        for (let i = 0; i < 30; i++) {
          const { sandbox } = await boat<{ sandbox: Sandbox }>("GET", `/sandboxes/${id}`);
          const state = stateOf(sandbox.state);
          if (state === "running") {
            await boat("POST", `/sandboxes/${id}/host`, hostedPort);
            return;
          }
          if (state !== "starting") return;
          await new Promise((r) => setTimeout(r, 2000));
        }
        console.error(`boat ${id}: still starting after 60s, port ${plan.port} not hosted`);
      } catch (e) {
        console.error(`boat ${id}: hosting port ${plan.port} failed: ${e instanceof Error ? e.message : e}`);
      }
    });
  }

  /// Boat has no pause: a stop keeps the disk, not the memory.
  async function stop(m: Machine): Promise<Machine> {
    if (m.state === "stopped" || m.state === "stopping") return m;
    await boat("POST", `/sandboxes/${m.id}/stop`, {});
    return { ...m, state: "stopping" };
  }

  async function lookup(id: string): Promise<MachineLookup> {
    if (!SANDBOX_ID.test(id)) return { kind: "unverified" };
    try {
      const result = await boat<{ sandbox?: Sandbox }>("GET", `/sandboxes/${id}`);
      const s = result?.sandbox;
      if (s?.id === id && ours(s)) return { kind: "managed", machine: machine(s) };
      return { kind: "unverified" };
    } catch (e) {
      if (e instanceof ProviderError && e.status === 404) return { kind: "absent" };
      throw e;
    }
  }

  return {
    name: "boat",

    async list() {
      return (await listOurs()).map(machine);
    },

    /// By id alone, and only a sandbox carrying Wain's label, so nothing else
    /// on the user's account is touched.
    async get(id) {
      const result = await lookup(id);
      return result.kind === "managed" ? result.machine : null;
    },

    lookup,

    async tagged(tag) {
      const [s] = await listOurs([[TAG, tag]]);
      return s ? machine(s) : null;
    },

    /// From the image's share code, with none of the account's own secrets
    /// (`noEnv`), since the machine is Wain's to set up. `files` land under
    /// the sandbox user's home before Boat reports it ready.
    async create(files, tag, options = {}) {
      const type = options.spec ? typeOf(options.spec) : undefined;
      if (options.spec && !type) throw new ProviderError(409, "spec_not_allowed", "Boat has no machine of that size.");
      const res = await boat<{ sandbox: Sandbox; hostedPorts?: { url?: string }[] }>(
        "POST",
        "/sandboxes",
        {
          from: options.image ?? plan.image,
          ...(type && { type }),
          noEnv: true,
          labels: tag ? { [LABEL.key]: LABEL.value, [TAG]: tag } : { [LABEL.key]: LABEL.value },
          ttlSeconds: plan.idleSeconds,
          hostedPorts: [hostedPort],
          files,
        },
        // A retry of a lost answer finds the same sandbox, not a second one.
        { "Idempotency-Key": randomUUID() },
      );
      hostWhenUp(res.sandbox.id);
      // A fresh create can answer before its subdomain is set; the hosted
      // port's URL already carries it.
      const fromUrl = res.hostedPorts?.[0]?.url?.match(/^https:\/\/([a-z0-9-]+)-\d+\.on\.boat\.dev/)?.[1];
      return machine({ ...res.sandbox, subdomain: res.sandbox.subdomain ?? fromUrl });
    },

    pause: stop,
    stop,

    async resume(m) {
      await boat("POST", `/sandboxes/${m.id}/resume`, { ttlSeconds: plan.idleSeconds });
      hostWhenUp(m.id);
      return { ...m, state: "starting" };
    },

    async delete(m) {
      // Boat refuses a delete whose confirm header doesn't name the sandbox.
      await boat("DELETE", `/sandboxes/${m.id}`, undefined, { "X-Ascii-Confirm-Delete": m.id }).catch((e) => {
        if (!(e instanceof ProviderError && e.status === 404)) throw e;
      });
    },

    /// Moves Boat's own auto-stop on, never earlier: the control plane's idle
    /// pause comes first, Boat's is the backstop.
    async keepAwake(m) {
      await boat("PATCH", `/sandboxes/${m.id}`, { ttlSeconds: plan.idleSeconds, extendOnly: true });
    },

    async snapshot() {
      throw new ProviderError(409, "not_saved", NO_SAVE);
    },
    async snapshotState() {
      return null;
    },
    async deleteSnapshot() {},
    async snapshotIds() { return []; },
    async deleteSnapshotById() { throw new ProviderError(409, "not_saved", NO_SAVE); },

    /// Only a base build runs commands on a machine, and bases build on Wain's own.
    async exec() {
      throw new ProviderError(409, "not_run", "A Boat machine doesn't run Wain's commands.");
    },

    async resizeDisk() {
      throw new ProviderError(409, "not_resized", "A Boat machine's disk comes with its size.");
    },
    /// Only a bot's machine is resized, and a bot runs on Wain Cloud alone.
    async resize() {
      throw new ProviderError(409, "not_resized", "A machine on your Boat keeps the size it was made at.");
    },

    /// The sizes this account may create now, of Cloud's three.
    async sizes() {
      const { machineTypes } = await boat<{ machineTypes?: { type: string; available: boolean }[] }>("GET", "/limits");
      return TYPES.filter((t) => machineTypes?.some((m) => m.type === t.type && m.available)).map(({ vcpus, memMiB }) => ({ vcpus, memMiB }));
    },
  };
}
