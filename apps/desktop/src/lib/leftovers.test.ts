import { describe, expect, it } from "vitest";

import { leftoverLine, type LeftoverServer } from "./leftovers";

const row = (patch: Partial<LeftoverServer>): LeftoverServer => ({
  pid: 42,
  port: 5173,
  process: "node",
  cwd: "/repo/app",
  sessionId: "s1",
  sessionTitle: "Fix the header",
  born: "12345",
  verified: false,
  pending: false,
  ...patch,
});

describe("leftoverLine", () => {
  it("states a candidate's evidence without claiming ownership", () => {
    expect(leftoverLine(row({}))).toBe("May belong to “Fix the header” · working directory matches · /repo/app");
  });

  it("states a verified leftover and its pending cleanup", () => {
    expect(leftoverLine(row({ verified: true, pending: true }))).toBe(
      "From “Fix the header” · verified leftover · cleanup pending · /repo/app",
    );
    expect(leftoverLine(row({ verified: true }))).toBe("From “Fix the header” · verified leftover · /repo/app");
  });

  it("falls back when the ended chat is gone from the index", () => {
    expect(leftoverLine(row({ verified: true, sessionTitle: null, cwd: null }))).toBe("From an ended chat · verified leftover");
  });
});
