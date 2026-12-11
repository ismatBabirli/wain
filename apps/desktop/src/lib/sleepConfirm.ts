import { useSyncExternalStore } from "react";

import { channel } from "@/lib/channel";

/// Sleeping stops live work (#396), so an unconfirmed sleep answers the
/// blockers first and this asks whether to stop them anyway. The pattern is
/// `askSettle`'s in [cloud.ts](./cloud.ts): module state, one dialog in App.
let sleepAsk: { blocked: string[]; resolve: (go: boolean) => void } | null = null;
const changed = channel<void>();

/// Asks whether to sleep anyway, given what sleep would stop. Answers
/// whether to go ahead. A second ask while one is up answers the first no.
export function askSleep(blocked: string[]): Promise<boolean> {
  sleepAsk?.resolve(false);
  return new Promise((resolve) => {
    sleepAsk = { blocked, resolve };
    changed.emit();
  });
}

export function answerSleep(go: boolean) {
  const ask = sleepAsk;
  if (!ask) return;
  sleepAsk = null;
  changed.emit();
  ask.resolve(go);
}

export function useSleepAsk(): { blocked: string[] } | null {
  return useSyncExternalStore(
    (on) => changed.subscribe(on),
    () => sleepAsk,
  );
}
