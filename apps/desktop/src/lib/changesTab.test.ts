import { describe, expect, it } from "vitest";

import { changesTabLabel, closeChangesTab, showInChangesTab } from "./changesTab";

describe("the Changes tab", () => {
  it("opens on the first file picked", () => {
    expect(showInChangesTab({}, "s1", "src/auth/session.ts")).toEqual({ s1: "src/auth/session.ts" });
  });

  it("reuses the one tab for another file", () => {
    const one = showInChangesTab({}, "s1", "src/auth/session.ts");
    const two = showInChangesTab(one, "s1", "src/auth/session.test.ts");
    expect(two).toEqual({ s1: "src/auth/session.test.ts" });
    expect(Object.keys(two)).toHaveLength(1);
  });

  it("answers the same object for the file already shown", () => {
    const one = showInChangesTab({}, "s1", "a.ts");
    expect(showInChangesTab(one, "s1", "a.ts")).toBe(one);
  });

  it("keeps each session's tab to itself", () => {
    const both = showInChangesTab(showInChangesTab({}, "s1", "a.ts"), "s2", "b.ts");
    expect(showInChangesTab(both, "s1", "c.ts")).toEqual({ s1: "c.ts", s2: "b.ts" });
    expect(closeChangesTab(both, "s1")).toEqual({ s2: "b.ts" });
  });

  it("closes, and a close with no tab changes nothing", () => {
    const one = showInChangesTab({}, "s1", "a.ts");
    expect(closeChangesTab(one, "s1")).toEqual({});
    expect(closeChangesTab(one, "s2")).toBe(one);
  });

  it("names the file alone", () => {
    expect(changesTabLabel("apps/desktop/src/auth/session.ts")).toBe("Changes · session.ts");
    expect(changesTabLabel("README.md")).toBe("Changes · README.md");
  });
});
