import { money, sizeLabel, sizeParts } from "@/lib/cloud";

/// Settings → Cloud's Plan and Usage cards (#255), as `cloud_billing` answers
/// them: the site's plan summary passed through the local server whole, and
/// every line the cards and the billing alerts say, built from it here. Drawn
/// to "Cloud 2 · Plans and spend" in Paper ("Wain — Design System" › Desktop).

export type Spender = {
  key: string;
  kind: "task" | "bot" | "base";
  title: string | null;
  /// A bot's name for a task its bot started, else a person's first name.
  by: string | null;
  size: string;
  seconds: number;
  cents: number;
};

export type BillingUsage = {
  from: string;
  to: string;
  /// One figure per day from `from`, today's still growing.
  days: number[];
  totalCents: number;
  sizes: { size: string; seconds: number; cents: number }[];
  /// Biggest first.
  spenders: Spender[];
};

export type BillingSummary = {
  organization: { id: string; name: string };
  plan: { id: string; name: string; priceCents: number };
  period: { start: string; end: string } | null;
  renewsAt: string | null;
  endsAt: string | null;
  nextPlan: string | null;
  includedCents: number;
  includedUsedCents: number;
  creditCents: number;
  leftCents: number;
  /// "$31.20 left · about 312 hours at 4 vCPU".
  left: string;
  trial: { open: boolean; on: boolean; cents: number };
  warning: { kind: "low" | "out" | "credit"; text: string } | null;
  /// Set while the org pays nothing: when its saved Cloud work is deleted.
  deletesAt: string | null;
  lapsedAt: string | null;
  ended: { plan: string; at: string | null } | null;
  usage: BillingUsage | null;
  /// Owner or admin: may buy on the site.
  manage: boolean;
};

/// The org Settings → Cloud last showed, so it opens there again.
export const CLOUD_ORG_KEY = "wain.cloudOrg";

const DAY = 86_400_000;
const LAPSE_DAYS = 30;
/// The size hours are counted at unless a row says otherwise.
const DEFAULT_SIZE = "4cpu-8gb";

/// "1 Jan", with the year only for a date more than six months off, so a
/// renewal next month reads as the boards draw it.
function shortDate(iso: string, now: Date): string {
  const d = new Date(iso);
  const opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" };
  if (Math.abs(d.getTime() - now.getTime()) > 183 * DAY) opts.year = "numeric";
  return d.toLocaleDateString("en-GB", opts);
}

/// "$20", or "$12.50" where it has cents.
export const price = (cents: number) => (cents % 100 === 0 ? `$${cents / 100}` : money(cents));

/// shortcut: the site's plan ids are its names lower-cased; read a name off the site if one stops being so.
const planName = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

/// The site's Billing page for the org, where every button here goes.
export const billingUrl = (site: string, slug: string) => `${site.replace(/\/$/, "")}/app/${slug}/billing`;

/// "Plus · $20 a month, plus tax", or "Free".
export const planTitle = (s: BillingSummary) =>
  s.plan.priceCents > 0 ? `${s.plan.name} · ${price(s.plan.priceCents)} a month, plus tax` : s.plan.name;

/// Free, with the trial still to take and nothing else to say: the card is
/// one row and a Try Cloud button. Only a manager can take it.
export const tryState = (s: BillingSummary) =>
  s.manage && s.plan.id === "free" && s.trial.open && !s.trial.on && s.leftCents <= 0 && !s.ended && !s.lapsedAt && !s.warning && !s.deletesAt;

/// The line under the plan's name, or null.
export function planDetail(s: BillingSummary, now = new Date()): string | null {
  const org = s.organization.name;
  if (s.endsAt) return `${s.plan.name} ends ${shortDate(s.endsAt, now)}. ${org} moves to Free and keeps its credit.`;
  if (s.nextPlan && s.period) return `Moves to ${planName(s.nextPlan)} on ${shortDate(s.period.end, now)}`;
  if (s.renewsAt) return `Renews ${shortDate(s.renewsAt, now)}`;
  if (s.trial.on) return `On the ${price(s.trial.cents)} trial`;
  if (s.ended?.at) return `${s.ended.plan} ended ${shortDate(s.ended.at, now)}`;
  if (tryState(s)) return "A $1 card check, refunded at once.";
  return null;
}

/// Days until the org's saved Cloud work is deleted, while that is 7 days off
/// or fewer; null otherwise.
function lapseDays(s: BillingSummary, now: Date): number | null {
  if (!s.deletesAt) return null;
  const left = (new Date(s.deletesAt).getTime() - now.getTime()) / DAY;
  return left > 0 && left <= 7 ? left : null;
}

/// The 30-day clock's sentence without what to do about it: the alert's body.
function lapseText(s: BillingSummary, now: Date): string | null {
  const days = lapseDays(s, now);
  if (days === null) return null;
  const org = s.organization.name;
  const on = shortDate(s.deletesAt!, now);
  if (days <= 1) return `Tomorrow, ${on}, ${org}'s saved Cloud tasks and bots on Cloud will be deleted.`;
  const since = shortDate(new Date(new Date(s.deletesAt!).getTime() - LAPSE_DAYS * DAY).toISOString(), now);
  return `${org} has had no Cloud plan or credit since ${since}. Its saved Cloud tasks and bots on Cloud will be deleted on ${on}.`;
}

export type Strip = { tone: "warn" | "out"; text: string; buttons: boolean };

/// The strip over the plan card: the 30-day clock inside its last week, else
/// the warning at $0, else the one at 80%.
export function planStrip(s: BillingSummary, now = new Date()): Strip | null {
  const lapse = lapseText(s, now);
  if (lapse) {
    const ask = s.manage ? "Add credit or pick a plan before then to keep them." : `Ask an admin of ${s.organization.name} to add credit or pick a plan.`;
    return { tone: "warn", text: `${lapse} ${ask}`, buttons: s.manage };
  }
  if (s.warning?.kind === "out") return { tone: "out", text: s.warning.text, buttons: false };
  if (s.warning?.kind === "low") return { tone: "warn", text: s.warning.text, buttons: false };
  return null;
}

/// Whether the plan row carries Change plan and Add credit: a manager's,
/// unless the strip carries them.
export const headerButtons = (s: BillingSummary, now = new Date()) => s.manage && !tryState(s) && !planStrip(s, now)?.buttons;

export type Meter = {
  /// "$31.20 left".
  amount: string;
  /// "· about 312 hours at 4 vCPU", absent at $0.
  hours: string | null;
  /// Share of the bar filled, 0 to 1; null draws no bar.
  used: number | null;
  tone: "normal" | "warn" | "out";
  /// Under the bar: "$13.80 of $20.00 used", and "$25.00 credit" at its end.
  start: string;
  end: string | null;
};

/// The balance block: what's left, the bar, and the figures under it. The
/// trial fills against its own amount, a plan against its included time;
/// credit alone draws no bar.
export function meter(s: BillingSummary): Meter {
  const [amount, ...rest] = s.left.split(" · ");
  const hours = s.leftCents > 0 && rest.length ? `· ${rest.join(" · ")}` : null;
  const tone = s.warning?.kind === "out" ? "out" : s.warning?.kind === "low" ? "warn" : "normal";
  const credit = s.creditCents > 0 ? `${money(s.creditCents)} credit` : null;
  if (s.trial.on) {
    const spent = Math.min(s.trial.cents, Math.max(0, s.trial.cents - s.creditCents));
    return { amount, hours, used: spent / s.trial.cents, tone, start: `${money(spent)} of ${money(s.trial.cents)} used`, end: null };
  }
  if (s.includedCents > 0) {
    return {
      amount,
      hours,
      used: Math.min(1, s.includedUsedCents / s.includedCents),
      tone,
      start: `${money(s.includedUsedCents)} of ${money(s.includedCents)} used`,
      end: credit,
    };
  }
  return { amount, hours, used: null, tone, start: credit ?? "No credit", end: null };
}

export type InfoLine = { text: string; muted: boolean };

/// The lines under the balance: credit taking over, the deletion that
/// happened, and a member's way to change anything.
export function planInfo(s: BillingSummary, now = new Date()): InfoLine[] {
  const org = s.organization.name;
  const lines: InfoLine[] = [];
  if (s.warning?.kind === "credit") lines.push({ text: s.warning.text, muted: false });
  if (s.lapsedAt && !s.deletesAt && s.plan.id === "free" && s.leftCents <= 0) {
    lines.push({
      text: `${org}'s saved Cloud tasks, bots on Cloud and project setups were deleted on ${shortDate(s.lapsedAt, now)}, after ${LAPSE_DAYS} days with no plan or credit.`,
      muted: false,
    });
  }
  // The member's strip already says who to ask.
  if (!s.manage && !lapseText(s, now)) lines.push({ text: `Ask an admin of ${org} to change the plan.`, muted: true });
  return lines;
}

// ── usage ─────────────────────────────────────────────────────────────────────

/// "December", where the billing month is a calendar month; "This month" otherwise.
export function monthName(u: BillingUsage): string {
  const from = new Date(u.from);
  const to = new Date(u.to);
  const calendar = from.getUTCDate() === 1 && to.getUTCDate() === 1 && (to.getUTCMonth() - from.getUTCMonth() + 12) % 12 === 1;
  return calendar ? from.toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" }) : "This month";
}

/// "December: $13.80".
export const usageTitle = (u: BillingUsage) => `${monthName(u)}: ${money(u.totalCents)}`;

/// The chart's two ends: "1 Dec" and "31 Dec".
export function usageEnds(u: BillingUsage, now = new Date()): [string, string] {
  const last = new Date(new Date(u.from).getTime() + (u.days.length - 1) * DAY);
  return [shortDate(u.from, now), shortDate(last.toISOString(), now)];
}

export type Bar = { share: number; state: "spent" | "today" | "none" };

/// Each day's bar as a share of the biggest day. Today's is still growing, so
/// it draws lighter; a day with nothing spent, or still to come, is a stub.
export function usageBars(u: BillingUsage, now = new Date()): Bar[] {
  const top = Math.max(0, ...u.days);
  const today = Math.floor((now.getTime() - new Date(u.from).getTime()) / DAY);
  return u.days.map((cents, i) => {
    if (i > today || cents <= 0 || top <= 0) return { share: 0, state: "none" };
    return { share: cents / top, state: i === today ? "today" : "spent" };
  });
}

/// "96 h", "40 min" under an hour, and "(8 vCPU)" after it where `size` isn't
/// the default one.
export function hours(seconds: number, size?: string): string {
  const h = Math.round(seconds / 3600);
  const time = h >= 1 ? `${h} h` : `${Math.max(1, Math.round(seconds / 60))} min`;
  const parts = size && size !== DEFAULT_SIZE ? sizeParts(size) : null;
  return parts ? `${time} (${parts.vcpu} vCPU)` : time;
}

export { sizeLabel };

/// A spender's name: its title, or what it is where it has none.
export const spenderTitle = (s: Spender) => s.title ?? (s.kind === "bot" ? "A bot" : s.kind === "base" ? "A project setup" : "A task");

/// The Show all dialog's line: "December: $13.80 across 14 tasks".
export const spendersLine = (u: BillingUsage) =>
  `${usageTitle(u)} across ${u.spenders.length} ${u.spenders.length === 1 ? "task" : "tasks"}`;

// ── alerts ────────────────────────────────────────────────────────────────────

export type BillingAlert = {
  /// Shown once: the kind, the org and the month or clock it belongs to.
  key: string;
  /// Spent along with it, so the 80% alert never follows the one at $0.
  also: string[];
  title: string;
  body: string;
};

/// The desktop alert the org's state calls for, if any (#255): the 30-day
/// clock at 7 days and at 1 day, to a manager or anyone with a machine there;
/// $0, to a manager or anyone whose machine it paused; 80%, to a manager.
export function billingAlert(
  s: BillingSummary,
  holds: { machine: boolean; paused: boolean },
  now = new Date(),
): BillingAlert | null {
  const org = s.organization;
  const lapse = lapseText(s, now);
  if (lapse && (s.manage || holds.machine)) {
    const kind = lapseDays(s, now)! <= 1 ? "lapse1" : "lapse7";
    return { key: `${kind}:${org.id}:${s.deletesAt}`, also: [`lapse7:${org.id}:${s.deletesAt}`], title: org.name, body: lapse };
  }
  const month = s.period?.start ?? "";
  if (s.warning?.kind === "out" && (s.manage || holds.paused)) {
    return { key: `out:${org.id}:${month}`, also: [`low:${org.id}:${month}`], title: org.name, body: s.warning.text };
  }
  if (s.warning?.kind === "low" && s.manage) return { key: `low:${org.id}:${month}`, also: [], title: org.name, body: s.warning.text };
  return null;
}
