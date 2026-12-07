import { invoke, type ServerId } from "@/lib/transport";
import type { ModelId } from "@/types/events";

export type PrewarmSelection = {
  cwd: string;
  server: ServerId;
  model: ModelId;
  key: string;
};

export type PrewarmLease = {
  id: string;
  cancel: () => void;
};

const IDLE_MS = 30_000;
const RENEW_MS = 50_000;

/** Owns the spare for one composer selection. */
export function composerPrewarm(cwd: string, server: ServerId, model: ModelId) {
  let active: (PrewarmLease & { started: number; ended: boolean }) | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;

  function take() {
    clearTimeout(idle);
    const lease = active;
    active = undefined;
    return lease;
  }

  function cancel() {
    take()?.cancel();
  }

  return {
    activity() {
      if (!active || Date.now() - active.started >= RENEW_MS) {
        cancel();
        const abort = new AbortController();
        const lease = {
          id: crypto.randomUUID(),
          cancel: () => abort.abort(),
          started: Date.now(),
          ended: false,
        };
        active = lease;
        void invoke("prewarm_fx", { id: lease.id, cwd, model }, server, abort.signal)
          .catch(() => {})
          .finally(() => { lease.ended = true; });
      }
      clearTimeout(idle);
      idle = setTimeout(cancel, IDLE_MS);
    },
    cancel,
    submit(): PrewarmLease | undefined {
      const lease = take();
      return lease?.ended ? undefined : lease;
    },
  };
}
