import { describe, expect, it } from "vitest";

import { LOCAL, noteSession } from "@/lib/transport";
import { dueOnFocus, localTurnRunning } from "./useUpdater";

const MIN = 60 * 1000;

describe("dueOnFocus", () => {
  it("checks when nothing has checked yet", () => {
    expect(dueOnFocus(null, 0)).toBe(true);
  });

  it("waits out the 15 minutes after a check", () => {
    expect(dueOnFocus(0, 1 * MIN)).toBe(false);
    expect(dueOnFocus(0, 15 * MIN)).toBe(false);
  });

  it("checks once more than 15 minutes have passed", () => {
    expect(dueOnFocus(0, 15 * MIN + 1)).toBe(true);
  });
});

describe("localTurnRunning", () => {
  it("holds a turn without a visible session row or remote pairing", () => {
    expect(localTurnRunning({ "local-update-turn": "in_progress" })).toBe(true);
  });

  it("allows an update with a remote server and sandbox still working", () => {
    const remote = "remote-update-turn";
    const sandbox = "sandbox-update-turn";
    noteSession(remote, "studio");
    noteSession(sandbox, "boat:example");
    try {
      expect(localTurnRunning({
        [remote]: "in_progress",
        [sandbox]: "in_progress",
        "local-update-turn": "completed",
      })).toBe(false);
    } finally {
      noteSession(remote, LOCAL);
      noteSession(sandbox, LOCAL);
    }
  });

  it("uses an older server's index until a live status supersedes it", () => {
    const local = { sessionId: "local-update-turn", status: "in_progress" } as const;
    const rows = [{ ...local, cwd: "/project" }];
    expect(localTurnRunning({}, rows)).toBe(true);
    expect(localTurnRunning({ [local.sessionId]: "idle" }, rows)).toBe(false);
    expect(localTurnRunning({}, [{ ...local, cwd: "wain://studio/project" }])).toBe(false);
  });
});
