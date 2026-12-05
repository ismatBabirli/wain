import { pool } from "../db.ts";
import { MACHINES } from "../plans.ts";
import { type Run, runEnd, spent } from "./meter.ts";

/// Settings → Cloud's Usage card (#255): the month's spend a bar per day, the
/// hours and cost by machine size, and what spent it, each task, bot and base
/// build with who started it. Read off `machine_run`, the one record of
/// spend, so it adds up to what billing charged before the stop at $0.

const DAY = 86_400_000;

export type UsageRun = Run & {
  size: string;
  /// The task's or bot's machine, or the base build, the run belongs to.
  key: string;
  kind: "task" | "bot" | "base";
  title: string | null;
  /// Who started it: a bot's name for a task its bot started, else a person's.
  by: string | null;
};

export type Spender = { key: string; kind: UsageRun["kind"]; title: string | null; by: string | null; size: string; seconds: number; cents: number };

/// The org's spend inside `[from, to)` as the card draws it. `days` holds one
/// figure per day from `from`, today's still growing; the last day is the one
/// holding `to`'s eve. Spenders are biggest first, each at the size it ran
/// longest at.
export function usageOf(runs: UsageRun[], from: Date, to: Date, now: Date) {
  const start = from.getTime();
  const end = to.getTime();
  const days = Array.from({ length: Math.max(1, Math.ceil((end - start) / DAY)) }, (_, i) => {
    const s = start + i * DAY;
    return Math.round(spent(runs, s, Math.min(s + DAY, end), now.getTime()).cents * 100) / 100;
  });
  const sizes = MACHINES.map((m) => ({ size: m.id, ...spent(runs.filter((r) => r.size === m.id), start, end, now.getTime()) })).filter((s) => s.seconds > 0);
  const byKey = new Map<string, UsageRun[]>();
  for (const r of runs) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
  const spenders: Spender[] = [];
  for (const [key, mine] of byKey) {
    const total = spent(mine, start, end, now.getTime());
    if (total.seconds <= 0) continue;
    const longest = mine.reduce((a, b) => (span(b, start, end, now) > span(a, start, end, now) ? b : a));
    spenders.push({ key, kind: longest.kind, title: longest.title, by: longest.by, size: longest.size, ...total });
  }
  spenders.sort((a, b) => b.cents - a.cents || b.seconds - a.seconds);
  return { from, to, days, totalCents: sizes.reduce((sum, s) => sum + s.cents, 0), sizes, spenders };
}

const span = (r: Run, from: number, to: number, now: Date) => Math.max(0, Math.min(runEnd(r, now.getTime()), to) - Math.max(r.startedAt.getTime(), from));

/// A person by their first name, as a member list beside a task reads.
const firstName = (name: string | null) => name?.trim().split(/\s+/)[0] || null;

/// [`usageOf`] for one org's month, its runs read with what each belongs to.
export async function orgUsage(orgId: string, from: Date, to: Date, now = new Date()) {
  const { rows } = await pool.query<Run & { size: string; machineId: string | null; buildId: string | null; kind: string | null; title: string | null; bot: string | null; slug: string | null; person: string | null }>(
    `select r."startedAt", r."endedAt", r."lastSeenAt", r."perHourCents", r.size, r."machineId", r."buildId",
            c.kind, c.title, b.title as bot, p.slug, u.name as person
       from machine_run r
       left join cloud_machine c on c.id = r."machineId"
       left join cloud_machine b on b.id = c."botId"
       left join cloud_base_build bb on bb.id = r."buildId"
       left join cloud_project p on p.id = bb."projectId"
       left join "user" u on u.id = coalesce(r."userId", c."userId", bb."startedBy")
      where r."organizationId" = $1 and r."startedAt" < $3 and (r."endedAt" is null or r."endedAt" > $2)`,
    [orgId, from, to],
  );
  const runs: UsageRun[] = rows.map((r) => ({
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    lastSeenAt: r.lastSeenAt,
    perHourCents: Number(r.perHourCents),
    size: r.size,
    key: r.machineId ?? `build:${r.buildId}`,
    kind: r.machineId ? (r.kind === "bot" ? "bot" : "task") : "base",
    title: r.machineId ? r.title : r.slug && `${r.slug} base`,
    by: r.bot ?? firstName(r.person),
  }));
  return usageOf(runs, from, to, now);
}
