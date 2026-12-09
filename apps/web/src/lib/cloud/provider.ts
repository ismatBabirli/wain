/// The seam between Wain Cloud's control plane and whoever rents it machines.
/// The control plane speaks only this; every provider-specific shape (ids,
/// metadata, URLs, a quirk worked around) stays inside an implementation.

/// What the app reads a machine's state as. A provider maps its own states
/// onto these, and an unknown one onto `starting`, so the app keeps waiting
/// rather than giving up on a machine that may be fine.
export type State = "starting" | "running" | "stopping" | "stopped" | "error";

/// One machine as the provider holds it. `url` is wain-serve's WebSocket, null
/// until the provider has given the machine an address.
export type Machine = { id: string; state: State; url: string | null; startOperation?: string; updatedAt?: string };

/// A file written into the machine's home before wain-serve starts.
export type File = { path: string; content: string };

/// What every machine is built with, fixed per deployment.
export type Plan = {
  /// The saved image a new machine starts from.
  image: string;
  /// wain-serve's port, which the provider exposes as `Machine.url`.
  port: number;
  /// The provider's own idle pause, a backstop behind the control plane's: a
  /// busy heartbeat restarts it.
  idleSeconds: number;
};

/// A machine's size as the provider spells it.
export type Spec = { vcpus: number; memMiB: number };

/// What one create may set apart from the plan: the saved image (a task's
/// own snapshot, on a restore), a size, and a disk size in GiB, which a
/// provider whose disks come at one fixed size leaves out.
export type CreateOptions = { image?: string; spec?: Spec; diskGiB?: number; restore?: { request: string; providerId?: string } };

export type SnapshotState = "saving" | "ready" | "failed";

/// What one command run on a machine came to.
export type ExecResult = { exitCode: number; stdout: string; stderr: string };

/// A provider's refusal or failure. `status` and `code` reach the client as
/// the HTTP answer, so a provider picks them for what they mean to the app:
/// 404 gone, 409 a state conflict, 429 a start limit, anything else 502.
export class ProviderError extends Error {
  // Plain fields, not parameter properties, which Node's type stripping refuses.
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/// The provider confirmed that this create attempt made no machine.
export class CreateRejected extends ProviderError {}
/// The provider confirms that this start operation failed.
export class StartRejected extends ProviderError {}

export type MachineLookup =
  | { kind: "managed"; machine: Machine }
  | { kind: "absent" }
  | { kind: "unverified" };

/// A machine provider, scoped to Wain Cloud: `list`, `get` and `tagged` never
/// answer a machine the same account made for anything else, and every call
/// that acts on a machine takes one they returned.
export interface Provider {
  readonly name: string;
  list(): Promise<Machine[]>;
  /// The Wain Cloud machine with this id, or null for any other id.
  get(id: string): Promise<Machine | null>;
  /// Retirement needs proof of absence even when a machine cannot be managed.
  lookup(id: string): Promise<MachineLookup>;
  /// `tag`, an opaque value, is kept on the machine for `tagged` to find it
  /// by. Files are written in order.
  create(files: File[], tag?: string, options?: CreateOptions): Promise<Machine>;
  /// The Wain Cloud machine created with `tag`, or null once it is gone.
  tagged(tag: string): Promise<Machine | null>;
  /// Pauses the machine, memory and disk kept.
  pause(m: Machine): Promise<Machine>;
  /// Shuts the machine down, nothing kept in memory: a base's snapshot is of
  /// a disk at rest, which nothing on it can still write to.
  stop(m: Machine): Promise<Machine>;
  /// Starts the same machine, replaying the request when a previous response was lost.
  resume(m: Machine, requestId?: string): Promise<Machine>;
  /// Reads the outcome of the start operation without moving the machine.
  startStatus?(m: Machine, operation: string): Promise<"pending" | "failed" | "succeeded" | "inactive_after_start">;
  /// Deletes the machine and its disk for good.
  delete(m: Machine): Promise<void>;
  /// Restarts the provider's idle clock, so a busy machine is not paused under a turn.
  keepAwake(m: Machine): Promise<void>;
  /// Saves the machine's disk under `name`, which a later create's `image`
  /// can name. May answer `saving` and need asking again.
  snapshot(m: Machine, name: string, requestId?: string): Promise<SnapshotState>;
  /// Where the newest snapshot saved under `name` stands, null where none is.
  snapshotState(name: string): Promise<SnapshotState | null>;
  /// Deletes every snapshot saved under `name`. None there answers the same.
  deleteSnapshot(name: string): Promise<void>;
  /// Retirement records provider IDs before removing any resources.
  snapshotIds(name: string): Promise<string[]>;
  /// Deletes only the captured snapshot, including on replay.
  deleteSnapshotById(id: string): Promise<void>;
  /// Grows the machine's disk to `gib`, while it runs.
  resizeDisk(m: Machine, gib: number): Promise<void>;
  /// Restarts the machine at another size, from running, paused or stopped
  /// alike; its disk is kept and its memory isn't. Answers it starting.
  resize(m: Machine, spec: Spec): Promise<Machine>;
  /// The sizes this account may create, or null where it takes any.
  sizes(): Promise<Spec[] | null>;
  /// Runs `argv` with no shell as the machine's user, in its home, and waits
  /// for it. `stdin` is kept out of the provider's command history.
  exec(m: Machine, argv: string[], opts?: { stdin?: string; timeoutSeconds?: number }): Promise<ExecResult>;
}
