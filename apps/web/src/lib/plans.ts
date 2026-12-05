/// Wain Cloud's machine sizes, plans, credit packs and trial (#255, #256), in
/// one place so a price or a cap changes without an app release. A size's
/// rate is copied onto each `machine_run` as it starts, so changing one here
/// never rewrites what a run already cost. A plan's price is also its Dodo
/// product's, which must change with it.

export type MachineId = "2cpu-4gb" | "4cpu-8gb" | "8cpu-16gb";

export type Machine = { id: MachineId; name: string; vcpu: number; memoryGb: number; perHourCents: number };

/// Smallest first. A 16 vCPU size waits until there is demand.
export const MACHINES: Machine[] = [
  { id: "2cpu-4gb", name: "2 vCPU · 4 GB", vcpu: 2, memoryGb: 4, perHourCents: 5 },
  { id: "4cpu-8gb", name: "4 vCPU · 8 GB", vcpu: 4, memoryGb: 8, perHourCents: 10 },
  { id: "8cpu-16gb", name: "8 vCPU · 16 GB", vcpu: 8, memoryGb: 16, perHourCents: 20 },
];

export const DEFAULT_MACHINE: MachineId = "4cpu-8gb";

export const machineById = (id: unknown): Machine | undefined => MACHINES.find((m) => m.id === id);

export type PlanId = "free" | "plus" | "pro";

/// `priceCents` is a month's price and `includedCents` the machine time it
/// includes each month, which doesn't roll over. `awake` is how many of the
/// org's Cloud machines may be awake at once: tasks, bots and base builds
/// alike. `largest` is the biggest size it starts. `bots` is whether its
/// bots may run on Cloud machines of their own (#258).
export type Plan = { id: PlanId; name: string; priceCents: number; includedCents: number; largest: MachineId; awake: number; bots: boolean };

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", priceCents: 0, includedCents: 0, largest: "4cpu-8gb", awake: 10, bots: false },
  plus: { id: "plus", name: "Plus", priceCents: 2000, includedCents: 2000, largest: "8cpu-16gb", awake: 10, bots: true },
  pro: { id: "pro", name: "Pro", priceCents: 10000, includedCents: 12000, largest: "8cpu-16gb", awake: 30, bots: true },
};

export const planById = (id: unknown): Plan | undefined => (typeof id === "string" && Object.hasOwn(PLANS, id) ? PLANS[id as PlanId] : undefined);

/// Credit packs an org can buy, in cents. Credit never expires and is spent
/// after the month's included time.
export const CREDIT_PACKS = [1000, 2500, 5000, 10000];

/// The trial: a card check of `TRIAL_CHECK_CENTS`, refunded at once, then
/// `TRIAL_CENTS` of credit, once per org and once per user.
export const TRIAL_CENTS = 500;
export const TRIAL_CHECK_CENTS = 100;

/// Awake at once on Free while the trial's credit is all it has had: bought
/// credit lifts it to Free's own cap.
export const TRIAL_AWAKE = 3;

/// Whether `plan` may start a machine of size `id`.
export function allows(plan: Plan, id: MachineId): boolean {
  const largest = machineById(plan.largest)!;
  const m = machineById(id);
  return !!m && m.vcpu <= largest.vcpu && m.memoryGb <= largest.memoryGb;
}
