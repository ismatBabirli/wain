import { describe, expect, test } from "vitest";

import { lostParts, ownerLine, reachLine, reposLine } from "./cloudGithub";

describe("Settings → Cloud's GitHub lines", () => {
  test("an owner says what it is and how many repos the app reaches", () => {
    expect(ownerLine({ type: "Organization", repos: "all" })).toBe("GitHub organization · All repositories");
    expect(ownerLine({ type: "User", repos: 3 })).toBe("GitHub account · 3 repositories");
    expect(ownerLine({ type: "User", repos: 1 })).toBe("GitHub account · 1 repository");
    expect(ownerLine({ type: null, repos: null })).toBe("");
    expect(reposLine(0)).toBe("0 repositories");
  });

  test("Show repositories counts what machines can reach", () => {
    expect(reachLine("Chatale AI", 2)).toBe("Chatale AI's Cloud machines can reach these 2. Each task gets one of them.");
    expect(reachLine("Plorigo", 1)).toBe("Plorigo's Cloud machines can reach this one. Each task gets one of them.");
  });

  test("a lost-access line sets its repo apart only where it names it", () => {
    expect(lostParts("Lost access to plorigo/wain: you can't push to it any more.", "plorigo/wain")).toEqual([
      "Lost access to ",
      "plorigo/wain",
      ": you can't push to it any more.",
    ]);
    expect(lostParts("Something else went wrong.", "plorigo/wain")).toBeNull();
    expect(lostParts("Lost access to x", "")).toBeNull();
  });
});
