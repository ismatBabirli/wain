import { describe, expect, it } from "vitest";

import { machinesDue, OFFLINE_AFTER_MS, type Lost } from "@/lib/machineAlerts";

describe("machinesDue", () => {
  const running = (m: string) => (m === "studio" ? ["a", "b", "c"] : []);

  it("row 10: a machine gone five minutes with sessions running alerts once, naming the count", () => {
    const lost = new Map<string, Lost>();
    const gone = [{ id: "studio", connected: false }];
    expect(machinesDue(lost, gone, running, 0)).toEqual([]);
    expect(machinesDue(lost, gone, running, OFFLINE_AFTER_MS - 1)).toEqual([]);
    expect(machinesDue(lost, gone, running, OFFLINE_AFTER_MS)).toEqual([{ machine: "studio", running: ["a", "b", "c"] }]);
    // Once per loss.
    expect(machinesDue(lost, gone, running, OFFLINE_AFTER_MS * 2)).toEqual([]);
  });

  it("row 26: coming back in time, or with nothing running, says nothing", () => {
    const lost = new Map<string, Lost>();
    machinesDue(lost, [{ id: "studio", connected: false }], running, 0);
    machinesDue(lost, [{ id: "studio", connected: true }], running, 60_000);
    expect(machinesDue(lost, [{ id: "studio", connected: false }], running, OFFLINE_AFTER_MS)).toEqual([]);

    const idle = new Map<string, Lost>();
    machinesDue(idle, [{ id: "box", connected: false }], running, 0);
    expect(machinesDue(idle, [{ id: "box", connected: false }], running, OFFLINE_AFTER_MS)).toEqual([]);
  });
});
