import { capture } from "../capture.ts";
import { pool } from "../db.ts";
import { billingPath } from "./checkout.ts";
import { type Cloud, ROW_C, type Row, shortDay as day } from "./cloud.ts";
import { cloudMail } from "./email.ts";
import { balance, type Db, ensureAccount, withBilling } from "./ledger.ts";
import { countBot, dropRow } from "./machines.ts";
import { dropProject } from "./projects.ts";
import { askAdmin, claim, MANAGES, mailEach, managerFooter, memberFooter, orgRow, siteUrl } from "./spend.ts";

/// The 30 days an org may hold Cloud tasks with no paid plan and no credit
/// (#255). The clock starts when it runs out holding something on Cloud,
/// warns 7 days and 1 day before the end, and at the end deletes what it
/// holds. A plan or credit before then stops it (`ledger.ts` clears
/// `outSince` on any purchase), and running out again starts a new one.
/// What it holds is its tasks, its bots' own machines, and its projects'
/// setups and bases (#259). Tasks on a user's own Boat are never held: Boat
/// bills them, not Wain.

export const LAPSE_DAYS = 30;
const DAY = 86_400_000;

type Held = { machines: Row[]; projects: { id: string }[] };

/// What the org still has on Wain's own Cloud.
async function held(db: Db, orgId: string): Promise<Held> {
  // One after the other: `db` may be a client inside a transaction.
  const machines = await db.query<Row>(`select ${ROW_C} from cloud_machine c where c."organizationId" = $1 and c.state <> 'deleted' and c.host = 'cloud'`, [
    orgId,
  ]);
  const projects = await db.query<{ id: string }>(`select id from cloud_project where "organizationId" = $1`, [orgId]);
  return { machines: machines.rows, projects: projects.rows };
}

/// Whether the org is on the clock: holding something on Cloud with no paid
/// plan and nothing left to spend.
async function outOf(db: Db, orgId: string, now: Date) {
  const [b, h] = await Promise.all([balance(db, orgId, now), held(db, orgId)]);
  const holds = h.machines.length + h.projects.length > 0;
  return { out: holds && (!b || (!b.paid && b.leftCents <= 0)), since: b?.account.outSince ?? null, held: h };
}

/// Moves every org's clock on: the sweep's, every ten minutes.
export async function lapse(cloud: Cloud, now = new Date()) {
  const { rows } = await pool.query<{ organizationId: string }>(
    `select "organizationId" from cloud_machine where state <> 'deleted' and host = 'cloud' union select "organizationId" from cloud_project
     union select "organizationId" from cloud_billing where "outSince" is not null`,
  );
  for (const { organizationId } of rows) {
    await lapseOrg(cloud, organizationId, now).catch((e) => console.error(`cloud billing ${organizationId}: clock not moved:`, e));
  }
}

async function lapseOrg(cloud: Cloud, orgId: string, now: Date) {
  // Read and written under the billing lock, so a purchase landing meanwhile
  // either stops the clock first or finds it already moved.
  const state = await withBilling(orgId, async (db) => {
    const o = await outOf(db, orgId, now);
    if (!o.out) {
      if (o.since) await db.query(`update cloud_billing set "outSince" = null where "organizationId" = $1`, [orgId]);
      return null;
    }
    if (o.since) return o;
    await ensureAccount(db, orgId, now);
    await db.query(`update cloud_billing set "outSince" = $2 where "organizationId" = $1`, [orgId, now]);
    return { ...o, since: now };
  });
  if (!state?.since) return;
  const since = state.since;
  const deletesAt = new Date(since.getTime() + LAPSE_DAYS * DAY);
  if (now >= deletesAt) return deleteHeld(cloud, orgId, since, now);
  const key = since.toISOString();
  if (now.getTime() >= deletesAt.getTime() - DAY) {
    if (await claim(pool, orgId, "lapse1", key)) {
      await claim(pool, orgId, "lapse7", key);
      await warn(orgId, state.held, since, deletesAt, true);
    }
  } else if (now.getTime() >= deletesAt.getTime() - 7 * DAY && (await claim(pool, orgId, "lapse7", key))) {
    await warn(orgId, state.held, since, deletesAt, false);
  }
}

/// Day 30: deletes what the org holds, tasks as a settle would, each row
/// marked `lapsed`, and projects as Remove project does. Checked again under
/// the lock first, so a purchase a moment ago deletes nothing. Anything the
/// provider fails to delete is left for the next sweep, and the clock with it.
async function deleteHeld(cloud: Cloud, orgId: string, since: Date, now: Date) {
  await withBilling(orgId, async (db) => {
    const o = await outOf(db, orgId, now);
    if (!o.out || o.since?.getTime() !== since.getTime()) return;
    let left = 0;
    for (const row of o.held.machines) {
      await dropRow(cloud, row, "lapsed").then(
        (dropped) => dropped.marked && row.kind === "bot" && countBot("cloud_bot_deleted", { why: "lapsed" }),
        (e) => {
          left++;
          console.error(`cloud ${row.id}: not deleted after 30 days without a plan or credit:`, e);
        },
      );
    }
    for (const p of o.held.projects) {
      await dropProject(cloud, p.id).catch((e) => {
        left++;
        console.error(`cloud project ${p.id}: not deleted after 30 days without a plan or credit:`, e);
      });
    }
    if (!left) {
      await db.query(`update cloud_billing set "outSince" = null, "lapsedAt" = $2 where "organizationId" = $1`, [orgId, now]);
      void capture("cloud_lapse_deleted", { tasks: String(o.held.machines.filter((r) => r.kind !== "bot").length) }, new Headers());
    }
  });
}

/// One item per kind held: "2 saved Cloud tasks", "Designer's Cloud machine",
/// "1 Cloud project's setup and base".
function heldLines(h: Held) {
  const tasks = h.machines.filter((r) => r.kind !== "bot").length;
  const projects = h.projects.length;
  return [
    ...(tasks ? [`${tasks} saved Cloud ${tasks === 1 ? "task" : "tasks"}`] : []),
    ...h.machines.filter((r) => r.kind === "bot").map((r) => `${r.title ?? "A bot"}'s Cloud machine, and everything on its disk`),
    ...(projects ? [`${projects} Cloud ${projects === 1 ? "project's setup and base" : "projects' setups and bases"}`] : []),
  ];
}

/// The 7-day or 1-day warning: to everyone who manages the org, listing all
/// it holds, and to each other member holding a task there, listing theirs
/// and telling them to ask an admin.
async function warn(orgId: string, all: Held, since: Date, deletesAt: Date, tomorrow: boolean) {
  const org = await orgRow(orgId);
  if (!org) return;
  const on = day(deletesAt);
  const subject = tomorrow ? `Tomorrow: ${org.name}'s Cloud tasks and bots will be deleted` : `${org.name}'s Cloud tasks and bots will be deleted on ${on}`;
  void capture("cloud_warning_sent", { warning: tomorrow ? "lapse1" : "lapse7" }, new Headers());
  const blocks = (h: Held) => [
    ...(tomorrow
      ? [`Tomorrow, ${on}, we'll delete what ${org.name} still has on Wain Cloud:`]
      : [`${org.name} has had no Cloud plan or credit since ${day(since)}, so its Cloud machines are paused.`, `On ${on}, we'll delete what ${org.name} still has on Wain Cloud:`]),
    heldLines(h),
    "Anything not pushed to GitHub will be lost, so push what you want to keep.",
  ];
  const { rows: members } = await pool.query<{ userId: string; email: string; manages: boolean }>(
    `select m."userId", u.email, (${MANAGES}) as manages from member m join "user" u on u.id = m."userId" where m."organizationId" = $1`,
    [orgId],
  );
  await mailEach(
    members.filter((m) => m.manages).map((m) => m.email),
    cloudMail({
      subject,
      blocks: [...blocks(all), `To keep everything, add credit or pick a plan before ${on}. It all comes back as it was.`],
      button: { label: "Open Billing", url: siteUrl(billingPath(org.slug)) },
      footer: managerFooter(org.name),
    }),
  );
  // A project is the org's, so only their own tasks and bots are each
  // member's news.
  for (const m of members.filter((m) => !m.manages)) {
    const theirs = all.machines.filter((r) => r.userId === m.userId);
    if (theirs.length) {
      await mailEach([m.email], cloudMail({ subject, blocks: [...blocks({ machines: theirs, projects: [] }), askAdmin(org.name)], footer: memberFooter(org.name) }));
    }
  }
}
