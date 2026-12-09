import type { ExecResult, File, Machine, Plan, Provider, Spec, State } from "./provider.ts";
import { ProviderError } from "./provider.ts";

/// An in-memory provider for tests. Machines start `starting` and stay there
/// until a test moves them with `set`. Every call lands in `calls`. `exec`
/// answers what `onExec` says, or an empty success.

type Held = Machine & { spec?: Spec; diskGiB: number; files: File[]; image: string; awake: number; tag?: string };
export type Call = { op: string; id?: string; arg?: unknown };
export type ExecHandler = (id: string, argv: string[], opts: { stdin?: string; timeoutSeconds?: number }) => ExecResult | Promise<ExecResult>;

export function fakeProvider(plan: Plan) {
  const held = new Map<string, Held>();
  const images = new Set([plan.image]);
  const saving = new Set<string>();
  const calls: Call[] = [];
  let n = 0;
  let failure: ProviderError | null = null;
  const snapshotByName = new Map<string, string>();
  const snapshotRequests = new Map<string, string>();
  let offered: Spec[] | null = null;
  let onExec: ExecHandler = () => ({ exitCode: 0, stdout: "", stderr: "" });

  const view = ({ id, state, url }: Held): Machine => ({ id, state, url });

  /// Logs the call, throws a queued failure, and finds the machine it names.
  function enter(op: string, id?: string, arg?: unknown) {
    calls.push({ op, id, arg });
    if (failure) {
      const e = failure;
      failure = null;
      throw e;
    }
    if (id === undefined) return undefined;
    const m = held.get(id);
    if (!m) throw new ProviderError(404, "not_found", `no machine ${id}`);
    return m;
  }

  const provider: Provider = {
    name: "fake",

    async list() {
      enter("list");
      return [...held.values()].map(view);
    },

    async get(id) {
      const result = await provider.lookup(id);
      return result.kind === "managed" ? result.machine : null;
    },

    async lookup(id) {
      enter("get", undefined, id);
      const m = held.get(id);
      return m ? { kind: "managed", machine: view(m) } : { kind: "absent" };
    },

    async create(files, tag, options = {}) {
      if (options.restore) {
        const m = [...held.values()].find((m) => m.tag === tag);
        if (m && (!options.restore.providerId || options.restore.providerId === m.id)) {
          enter("restoreReplay", m.id, tag);
          return view(m);
        }
        if (options.restore.providerId) throw new ProviderError(409, "restore_owner_changed", "The restore owner changed.");
      }
      enter("create", undefined, files);
      if (options.image && !images.has(options.image)) throw new ProviderError(404, "image_not_found", `no image ${options.image}`);
      n++;
      const m: Held = {
        id: `m_${n}`,
        state: "starting",
        url: `wss://fake-${n}.test`,
        files,
        image: options.image ?? plan.image,
        spec: options.spec,
        diskGiB: options.diskGiB ?? 20,
        awake: 0,
        tag,
      };
      held.set(m.id, m);
      return view(m);
    },

    async tagged(tag) {
      enter("tagged", undefined, tag);
      const m = [...held.values()].find((m) => m.tag === tag);
      return m ? view(m) : null;
    },

    async pause(m) {
      const h = enter("pause", m.id)!;
      h.state = "stopping";
      return view(h);
    },

    async stop(m) {
      const h = enter("stop", m.id)!;
      h.state = "stopping";
      return view(h);
    },

    async resume(m) {
      const h = enter("resume", m.id)!;
      if (h.state !== "stopped") throw new ProviderError(409, "not_stopped", `${m.id} is ${h.state}`);
      h.state = "starting";
      return view(h);
    },

    async delete(m) {
      enter("delete", m.id);
      held.delete(m.id);
    },

    async keepAwake(m) {
      enter("keepAwake", m.id)!.awake++;
    },

    async snapshot(m, name, requestId) {
      enter("snapshot", m.id, name);
      if (requestId) {
        if (!snapshotRequests.has(requestId)) {
          const id = crypto.randomUUID();
          snapshotRequests.set(requestId, id);
          snapshotByName.set(name, id);
          images.add(name);
        }
        return saving.has(name) ? "saving" : "ready";
      }
      if (!images.has(name)) snapshotByName.set(name, crypto.randomUUID());
      images.add(name);
      return saving.has(name) ? "saving" : "ready";
    },

    async snapshotState(name) {
      enter("snapshotState", undefined, name);
      return saving.has(name) ? "saving" : images.has(name) ? "ready" : null;
    },

    async deleteSnapshot(name) {
      enter("deleteSnapshot", undefined, name);
      images.delete(name);
      snapshotByName.delete(name);
    },

    async snapshotIds(name) {
      enter("snapshotIds", undefined, name);
      if (!images.has(name)) return [];
      const id = snapshotByName.get(name) ?? crypto.randomUUID();
      snapshotByName.set(name, id);
      return [id];
    },

    async deleteSnapshotById(id) {
      enter("deleteSnapshotById", undefined, id);
      for (const [name, snapshot] of snapshotByName) {
        if (snapshot === id) {
          images.delete(name);
          snapshotByName.delete(name);
        }
      }
    },

    async resizeDisk(m, gib) {
      enter("resizeDisk", m.id, gib)!.diskGiB = gib;
    },

    async resize(m, spec) {
      const h = enter("resize", m.id, spec)!;
      h.spec = spec;
      h.state = "starting";
      return view(h);
    },

    async sizes() {
      enter("sizes");
      return offered;
    },

    async exec(m, argv, opts = {}) {
      const h = enter("exec", m.id, argv)!;
      if (h.state !== "running") throw new ProviderError(409, "machine_not_running", `${m.id} is ${h.state}`);
      return onExec(m.id, argv, opts);
    },
  };

  return {
    provider,
    calls,
    /// What the fake holds behind a machine: its files, image, size and keep-awakes.
    held: (id: string) => held.get(id),
    set(id: string, state: State) {
      held.get(id)!.state = state;
    },
    /// The next call throws this, the way a provider refusing or out of reach does.
    failNext(e: ProviderError) {
      failure = e;
    },
    /// What every `exec` answers from now on.
    onExec(handler: ExecHandler) {
      onExec = handler;
    },
    /// The sizes the account offers; null, the default, takes any.
    offer(specs: Spec[] | null) {
      offered = specs;
    },
    images,
    /// Snapshots under these names read `saving` until taken out; the rest are ready at once.
    saving,
  };
}
