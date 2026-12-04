import type { PlanId } from "../plans.ts";

/// Where Wain Cloud asks billing (#255) what an org may run. The control plane
/// records spend itself, one `machine_run` per awake period (`meter.ts`), and
/// pauses every awake machine of an org whose `leftCents` reaches zero. The
/// ledger (`ledger.ts`) answers it from the org's plan and credit.

export type Standing = {
  plan: PlanId;
  /// On Free with only the trial's credit so far, which keeps the trial's
  /// awake cap until credit is bought.
  trial: boolean;
  /// What the org can still spend this month: included time left, then credit.
  leftCents: number;
};

export type Billing = {
  /// Null where the org has never had a paid plan or credit, so no Cloud at all.
  standing(orgId: string): Promise<Standing | null>;
};
