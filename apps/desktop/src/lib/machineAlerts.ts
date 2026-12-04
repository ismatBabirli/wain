/// How long a machine with sessions running may be gone before the reader
/// hears of it (#224, row 10): long enough for a restart or a network blip.
export const OFFLINE_AFTER_MS = 5 * 60_000;

export type Lost = { since: number; running: string[]; told: boolean };

/// Follows each remote machine's connection, and answers the ones due an
/// alert now: gone for `OFFLINE_AFTER_MS` with sessions running when they
/// went, each once per loss. One alert per machine, however many sessions.
///
/// `lost` is kept by the caller between calls; `running` names a machine's
/// sessions mid-turn, read when it drops, since a dropped machine says no more.
export function machinesDue(
  lost: Map<string, Lost>,
  machines: readonly { id: string; connected: boolean }[],
  running: (machine: string) => string[],
  now: number,
): { machine: string; running: string[] }[] {
  const due: { machine: string; running: string[] }[] = [];
  for (const { id, connected } of machines) {
    if (connected) {
      // Back online is row 26: nothing to say.
      lost.delete(id);
      continue;
    }
    let gone = lost.get(id);
    if (!gone) {
      gone = { since: now, running: running(id), told: false };
      lost.set(id, gone);
    }
    if (!gone.told && gone.running.length > 0 && now - gone.since >= OFFLINE_AFTER_MS) {
      gone.told = true;
      due.push({ machine: id, running: gone.running });
    }
  }
  for (const id of lost.keys()) if (!machines.some((m) => m.id === id)) lost.delete(id);
  return due;
}
