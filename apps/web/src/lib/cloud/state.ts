import { pool } from "../db.ts";
import { DEFAULT_MACHINE, MACHINES, PLANS, TRIAL_AWAKE } from "../plans.ts";
import type { Cloud } from "./cloud.ts";
import { isSlug } from "./github.ts";
import { balance, trialOpen } from "./ledger.ts";
import { botSize, repoHolders } from "./machines.ts";
import { botsAllowed } from "./meter.ts";
import { blocked, greyed } from "./picker.ts";
import { Refused } from "./refused.ts";
import { isLow } from "./spend.ts";

/// What the machine picker draws before a start (#256): the sizes, every org
/// of the user's with its plan, balance and why Cloud is greyed there, and
/// for a repo, which of those orgs hold it. The lines are the picker's own
/// words; a start refused for the same reason says it the way `admit` does.

const manages = (role: string) => role.split(",").some((r) => r.trim() === "owner" || r.trim() === "admin");

/// `repo` is `owner/name`, or absent for the orgs alone.
export async function cloudState(cloud: Cloud, userId: string, repo: string | null) {
  if (repo !== null && !isSlug(repo)) throw new Refused(400, "invalid_repo", "That isn't a GitHub repo.");
  const { rows } = await pool.query<{ id: string; name: string; slug: string; role: string; awake: string }>(
    `select o.id, o.name, o.slug, m.role,
            (select count(*) from machine_run r where r."organizationId" = o.id and r."endedAt" is null) as awake
       from member m join organization o on o.id = m."organizationId" where m."userId" = $1 order by o.name`,
    [userId],
  );
  const orgs = await Promise.all(
    rows.map(async (o) => {
      const standing = await cloud.billing.standing(o.id);
      const plan = PLANS[standing?.plan ?? "free"];
      const cap = standing?.trial ? TRIAL_AWAKE : plan.awake;
      const awake = Number(o.awake);
      return {
        id: o.id,
        slug: o.slug,
        name: o.name,
        plan: { id: plan.id, name: plan.name },
        trial: { open: await trialOpen(pool, o.id, userId), on: !!standing?.trial },
        leftCents: Math.max(0, Math.round(standing?.leftCents ?? 0)),
        // At the 80% warning: the Cloud row's "80% used" mark (#255).
        low: !!standing && isLow(await balance(pool, o.id), o.name),
        awake,
        awakeCap: cap,
        largest: plan.largest,
        manage: manages(o.role),
        blocked: blocked(plan),
        refused: greyed(o.name, standing, awake, cap),
        // A bot's machine (#258): whether this org may run one, and the size it starts at.
        bots: botsAllowed(standing),
        botSize: await botSize(o.id),
      };
    }),
  );
  const held = repo ? await repoHolders(userId, repo) : null;
  return {
    sizes: MACHINES.map(({ id, name, vcpu, memoryGb, perHourCents }) => ({ id, name, vcpu, memoryGb, perHourCents })),
    defaultSize: DEFAULT_MACHINE,
    orgs,
    repo: repo &&
      held && {
        slug: repo,
        owner: held.owner ?? repo.split("/")[0],
        orgIds: held.orgs.map((o) => o.id),
        // `no_org` whatever is missing: each client's Connect GitHub opens
        // GitHub's install page, which is where every one of them is fixed.
        refused: held.missing && { code: "no_org", message: held.missing },
      },
  };
}
