import { allows, MACHINES, type MachineId, type Plan, PLANS } from "../plans.ts";
import type { Standing } from "./billing.ts";

/// The machine picker's lines (#256), apart from `state.ts` so they test with
/// no database.

export type Greyed = { code: "no_plan" | "out_of_time" | "machine_cap"; message: string };

/// Why an org's Cloud row is greyed, checked in `admit`'s order, or null.
export function greyed(name: string, standing: Standing | null, awake: number, cap: number): Greyed | null {
  if (!standing) return { code: "no_plan", message: `No plan on ${name}` };
  if (standing.leftCents <= 0) return { code: "out_of_time", message: `${name} is out of Cloud time` };
  if (awake >= cap) return { code: "machine_cap", message: `${name} has ${awake} of ${cap} Cloud machines awake.` };
  return null;
}

/// The sizes `plan` doesn't take, each with the line the size menu shows:
/// the cheapest plan that does, "and up".
export function blocked(plan: Plan): Partial<Record<MachineId, string>> {
  const out: Partial<Record<MachineId, string>> = {};
  for (const m of MACHINES) {
    if (allows(plan, m.id)) continue;
    const first = Object.values(PLANS).find((p) => allows(p, m.id));
    if (first) out[m.id] = `${first.name} and up`;
  }
  return out;
}
