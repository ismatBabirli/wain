import type { PlanId } from "../plans.ts";

/// Where Wain Cloud asks billing (#255) what an org may run. The control plane
/// records spend itself, one `machine_run` per awake period (`meter.ts`), and
/// pauses every awake machine of an org whose `leftCents` reaches zero; what
/// a plan includes, credit, and the warnings around both are billing's.

export type Standing = {
  plan: PlanId;
  /// On Free with only the trial's credit so far, which keeps the trial's
  /// awake cap until credit is bought.
  trial: boolean;
  /// What the org can still spend this period: included time left, then
  /// credit. Billing works it out with `orgSpend` from `meter.ts`.
  leftCents: number;
};

export type Billing = {
  /// Null where the org has no paid plan and no credit, so no Cloud at all.
  standing(orgId: string): Promise<Standing | null>;
};

/// Until billing lands, no org has a plan or credit: every start and wake is
/// refused, and nothing can run up a bill.
export const noBilling: Billing = { standing: async () => null };
