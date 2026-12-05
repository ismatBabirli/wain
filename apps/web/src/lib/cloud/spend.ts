import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { SITE } from "../links.ts";
import { sendMail } from "../mail.ts";
import { DEFAULT_MACHINE, machineById, PLANS, TRIAL_AWAKE, TRIAL_CENTS } from "../plans.ts";
import { billingPath } from "./checkout.ts";
import { cloudMail, type Mail } from "./email.ts";
import { type Balance, balance, type Db, trialOpen } from "./ledger.ts";
import { Refused } from "./refused.ts";
import { orgUsage } from "./usage.ts";

/// What an org has left, said the way #255 says it everywhere: dollars, with
/// rough hours at the default size beside them, never "credits". And the
/// warnings at 80%, when credit takes over, and at $0, each emailed once a
/// month to whoever manages the org.

export const money = (cents: number) => `$${(Math.max(0, cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/// A price or a plan's included time: "$20", or "$12.50" where it has cents.
export const price = (cents: number) => (cents % 100 === 0 ? `$${(cents / 100).toLocaleString("en-US")}` : money(cents));

/// "31 Jan".
export const day = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

const DEFAULT = machineById(DEFAULT_MACHINE)!;

/// "about 64 hours at 4 vCPU": what `cents` buys at the default size.
export function hoursLine(cents: number) {
  const hours = Math.floor(Math.max(0, cents) / DEFAULT.perHourCents);
  return `about ${hours.toLocaleString("en-US")} ${hours === 1 ? "hour" : "hours"} at ${DEFAULT.vcpu} vCPU`;
}

/// "$6.40 left · about 64 hours at 4 vCPU".
export const leftLine = (cents: number) => `${money(cents)} left · ${hoursLine(cents)}`;

/// Where the site sends people from an email: its own address, or the dev
/// site's while testing.
export const siteUrl = (path: string) => new URL(path, process.env.NEXT_PUBLIC_SITE_URL || SITE).toString();

export type Warning = { kind: "low" | "out" | "credit"; text: string };

/// The warning the org's balance calls for now: `out` at $0, `low` at or under
/// 20% of what it could spend this month (included time, plus the credit it
/// held at the start of the month and bought since), and `credit` once the
/// included time is used up and credit pays. The strip shows it until the
/// balance is back above 20%.
export function warningOf(b: Balance, org: string): Warning | null {
  if (!b.funded) return null;
  const budget = b.spentCents + b.leftCents;
  if (b.leftCents <= 0) return { kind: "out", text: `${org} is out of Cloud time. Its Cloud machines are paused.` };
  if (b.leftCents <= budget * 0.2) {
    return { kind: "low", text: `${org} has used 80% of its Cloud time this month: ${money(b.leftCents)} left, ${hoursLine(b.leftCents)}.` };
  }
  if (b.account.includedCents > 0 && b.includedLeftCents <= 0 && b.creditLeftCents > 0) {
    const plan = PLANS[b.account.includedPlan ?? b.account.plan];
    return { kind: "credit", text: `${plan.name}'s ${price(b.account.includedCents)} is used up. Cloud is now spending ${org}'s credit: ${money(b.creditLeftCents)} left.` };
  }
  return null;
}

/// Claims a warning for sending: true the first time `kind` is claimed for `key`.
export async function claim(db: Db, orgId: string, kind: string, key: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into cloud_notice (id, "organizationId", kind, key, "sentAt") values ($1, $2, $3, $4, now()) on conflict do nothing`,
    [crypto.randomUUID(), orgId, kind, key],
  );
  return !!rowCount;
}

/// SQL: whether member row `m` owns or administers its org. Better Auth keeps
/// several roles comma-separated.
export const MANAGES = `string_to_array(replace(m.role, ' ', ''), ',') && array['owner', 'admin']`;

export type Org = { id: string; name: string; slug: string };

export async function orgRow(orgId: string): Promise<Org | null> {
  const { rows } = await pool.query<Org>(`select id, name, slug from organization where id = $1`, [orgId]);
  return rows[0] ?? null;
}

/// The emails of everyone who manages the org.
export async function managers(orgId: string): Promise<string[]> {
  const { rows } = await pool.query<{ email: string }>(
    `select u.email from member m join "user" u on u.id = m."userId" where m."organizationId" = $1 and ${MANAGES}`,
    [orgId],
  );
  return rows.map((r) => r.email);
}

/// Sends one email to each address, once each, from Wain Cloud; a failure is
/// said and the rest still go.
export async function mailEach(to: Iterable<string>, mail: Mail) {
  for (const address of new Set(to)) {
    await sendMail({ to: address, ...mail, fromName: "Wain Cloud" }).catch((e) => console.error(`cloud billing: mail "${mail.subject}" not sent:`, e));
  }
}

/// Why each reader of a billing email got it.
export const managerFooter = (org: string) => `You get this because you manage ${org}'s Cloud billing.`;
export const memberFooter = (org: string) => `You get this because you have Cloud tasks in ${org}.`;
export const askAdmin = (org: string) => `Ask an admin of ${org} to add credit or pick a plan.`;

/// Emails one org's spend warning, if it is due and not yet sent this month.
/// At $0 the members whose machines paused for it are told too, and an org
/// with no paid plan hears about the 30-day deletion. A warning at $0 also
/// spends the 80% one, so the two never arrive together.
async function notifyOrg(orgId: string, now: Date) {
  const [b, org] = await Promise.all([balance(pool, orgId, now), orgRow(orgId)]);
  if (!b || !org) return;
  const w = warningOf(b, org.name);
  if (!w) return;
  const key = b.account.periodStart.toISOString();
  if (!(await claim(pool, orgId, w.kind, key))) return;
  if (w.kind === "out") await claim(pool, orgId, "low", key);
  void capture("cloud_warning_sent", { warning: w.kind }, new Headers());
  const button = { label: "Open Billing", url: siteUrl(billingPath(org.slug)) };
  const footer = managerFooter(org.name);
  if (w.kind === "low") {
    const blocks = [w.text, "At $0 its Cloud machines pause. Add credit or change the plan to keep them running."];
    return mailEach(await managers(orgId), cloudMail({ subject: `${org.name} has used 80% of its Cloud time`, blocks, button, footer }));
  }
  if (w.kind === "credit") {
    return mailEach(await managers(orgId), cloudMail({ subject: `${org.name} is now spending its Cloud credit`, blocks: [w.text], button, footer }));
  }
  const subject = `${org.name} is out of Cloud time`;
  const lapse = b.paid
    ? []
    : [`If ${org.name} has no plan or credit for 30 days, its saved Cloud tasks, bots on Cloud and project setups are deleted. We'll warn you 7 days and 1 day before.`];
  const blocks = [w.text, "Add credit or pick a plan and they wake up and finish what they were doing.", ...lapse];
  await mailEach(await managers(orgId), cloudMail({ subject, blocks, button, footer }));
  const { rows } = await pool.query<{ email: string }>(
    `select distinct u.email from cloud_machine c join "user" u on u.id = c."userId"
       join member m on m."organizationId" = c."organizationId" and m."userId" = c."userId"
      where c."organizationId" = $1 and c.state = 'paused' and c."pausedFor" = 'no_credit' and not (${MANAGES})`,
    [orgId],
  );
  await mailEach(
    rows.map((r) => r.email),
    cloudMail({ subject, blocks: [w.text, ...lapse, askAdmin(org.name)], footer: memberFooter(org.name) }),
  );
}

/// Every org whose machines ran in the last quarter hour, warned where its
/// spend calls for it: the wake job's, each minute.
export async function spendNotices(now = new Date()) {
  const { rows } = await pool.query<{ organizationId: string }>(
    `select distinct "organizationId" from machine_run where "endedAt" is null or "endedAt" > $1`,
    [new Date(now.getTime() - 15 * 60_000)],
  );
  for (const { organizationId } of rows) await notifyOrg(organizationId, now).catch((e) => console.error(`cloud billing ${organizationId}: not warned:`, e));
}

/// Whether the org is at its 80% warning: what the machine picker's "80%
/// used" mark shows.
export const isLow = (b: Balance | null, org: string) => !!b && warningOf(b, org)?.kind === "low";

/// Settings → Cloud's plan and usage cards for one org, as any member reads
/// them: the plan and its price, its month, the included time used, credit,
/// the balance, the trial, the awake cap, the warning, the 30-day clock, the
/// plan that last ended, and the month's usage. Buying is the website's;
/// `manage` says whether the reader may buy there.
export async function planSummary(userId: string, orgId: string, now = new Date()) {
  const { rows } = await pool.query<Org & { role: string }>(
    `select o.id, o.name, o.slug, m.role from member m join organization o on o.id = m."organizationId" where m."userId" = $1 and o.id = $2`,
    [userId, orgId],
  );
  const org = rows[0];
  if (!org) throw new Refused(404, "not_found", "No such organization.");
  const b = await balance(pool, orgId, now);
  const a = b?.account;
  const plan = PLANS[a?.plan ?? "free"];
  const deletesAt = a?.outSince ? new Date(a.outSince.getTime() + 30 * 86_400_000) : null;
  return {
    organization: { id: org.id, name: org.name },
    plan: { id: plan.id, name: plan.name, priceCents: plan.priceCents },
    status: a?.status ?? "active",
    period: a ? { start: a.periodStart, end: a.periodEnd } : null,
    renewsAt: a?.dodoSubscriptionId && !a.cancelAtPeriodEnd ? a.periodEnd : null,
    endsAt: a?.dodoSubscriptionId && a.cancelAtPeriodEnd ? a.periodEnd : null,
    nextPlan: a?.nextPlan ?? null,
    includedCents: a?.includedCents ?? 0,
    includedUsedCents: Math.round(Math.min(a?.includedUsedCents ?? 0, a?.includedCents ?? 0)),
    creditCents: Math.round(b?.creditLeftCents ?? 0),
    leftCents: Math.round(b?.leftCents ?? 0),
    left: leftLine(b?.leftCents ?? 0),
    trial: { open: await trialOpen(pool, orgId, userId), on: !!b?.trial, cents: TRIAL_CENTS },
    awakeCap: b?.trial ? TRIAL_AWAKE : plan.awake,
    warning: b ? warningOf(b, org.name) : null,
    deletesAt,
    lapsedAt: a?.lapsedAt ?? null,
    ended: a?.plan === "free" && a.endedPlan ? { plan: PLANS[a.endedPlan].name, at: a.endedAt } : null,
    usage: a ? await orgUsage(orgId, a.periodStart, a.periodEnd, now) : null,
    manage: org.role.split(",").some((r) => r.trim() === "owner" || r.trim() === "admin"),
  };
}
