import { describe, expect, it } from "vitest";

import { hideSecrets } from "@/lib/terminalSecrets";

describe("hideSecrets", () => {
  it("covers a provider's prefixed key and nothing around it", () => {
    const line = "export KEY sk-proj-abcdefghijklmnop1234 done";
    const [[from, to]] = hideSecrets(line);
    expect(line.slice(from, to)).toBe("sk-proj-abcdefghijklmnop1234");
  });

  it("covers the value after a name that says it is one", () => {
    const line = 'DATABASE_PASSWORD="hunter2hunter2" npm start';
    const [[from, to]] = hideSecrets(line);
    expect(line.slice(from, to)).toBe("hunter2hunter2");
  });

  it("merges overlapping finds into one cover", () => {
    expect(hideSecrets("GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz")).toEqual([[13, 43]]);
  });

  it("leaves ordinary output alone", () => {
    expect(hideSecrets("✓ auth/session.test.ts (6 tests) 38ms")).toEqual([]);
    expect(hideSecrets("token: abc")).toEqual([]);
  });
});
