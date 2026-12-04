/// Wain Cloud's machine sizes and what each plan allows (#255, #256), in one
/// place so a price or a cap changes without an app release. A size's rate is
/// copied onto each `machine_run` as it starts, so changing one here never
/// rewrites what a run already cost.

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

/// `awake` is how many of the org's Cloud machines may be awake at once:
/// tasks, bots and base builds alike. `largest` is the biggest size it starts.
export type Plan = { id: PlanId; name: string; largest: MachineId; awake: number };

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", largest: "4cpu-8gb", awake: 10 },
  plus: { id: "plus", name: "Plus", largest: "8cpu-16gb", awake: 10 },
  pro: { id: "pro", name: "Pro", largest: "8cpu-16gb", awake: 30 },
};

/// Awake at once on Free while the trial's credit is all it has had: bought
/// credit lifts it to Free's own cap.
export const TRIAL_AWAKE = 3;

/// Whether `plan` may start a machine of size `id`.
export function allows(plan: Plan, id: MachineId): boolean {
  const largest = machineById(plan.largest)!;
  const m = machineById(id);
  return !!m && m.vcpu <= largest.vcpu && m.memoryGb <= largest.memoryGb;
}
