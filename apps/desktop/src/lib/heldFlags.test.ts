import { describe, expect, it, vi } from "vitest";

import { afterFlagCommit, dismissCleanupWarnings, finishSessionEnd, holdSessionEnd, onHeldEndRefused, overlayHeld, type HeldFlag, type SessionEnd } from "@/lib/heldFlags";
import { invoke, listen, type ServerEventCallback } from "@/lib/transport";
import type { SessionIndexItem } from "@/types/events";

vi.mock("./transport", () => ({
  LOCAL: "local",
  invoke: vi.fn(),
  listen: vi.fn(),
}));

const row = (sessionId: string, over: Partial<SessionIndexItem> = {}) =>
  ({ sessionId, aside: false, pinned: false, modified: "2026-11-10T00:00:00Z", ...over }) as SessionIndexItem;

const held = (sessionId: string, over: Partial<HeldFlag> = {}): HeldFlag => ({
  machine: "boat",
  sessionId,
  aside: true,
  at: "2026-11-14T00:00:00Z",
  ...over,
});

describe("overlayHeld", () => {
  it("sinks a held row and leaves the rest alone", () => {
    const items = [row("a"), row("b", { pinned: true })];
    const out = overlayHeld(items, [held("b", { pinned: false })]);
    expect(out[0]).toBe(items[0]);
    expect(out[1]).toMatchObject({ aside: true, pinned: false, modified: "2026-11-10T00:00:00Z" });
  });

  it("brings one back on the held time, so the three-day clock restarts", () => {
    const out = overlayHeld([row("a", { aside: true })], [held("a", { aside: false })]);
    expect(out[0]).toMatchObject({ aside: false, pinned: false, modified: "2026-11-14T00:00:00Z" });
  });

  it("never moves a newer row's time back", () => {
    const out = overlayHeld([row("a", { modified: "2026-11-15T00:00:00Z" })], [held("a", { aside: false })]);
    expect(out[0].modified).toBe("2026-11-15T00:00:00Z");
  });

  it("draws a held settle as settled and leaves set aside and the time alone", () => {
    const created = "2026-11-10T00:00:00Z";
    const item = row("a", { aside: true, created });
    const out = overlayHeld([item], [held("a", { aside: undefined, archived: true, end: { created, delete: false } })]);
    expect(out[0]).toMatchObject({ archived: true, aside: true, modified: "2026-11-10T00:00:00Z" });
    expect(overlayHeld([item], [held("a", { aside: undefined, archived: true })])[0]).toBe(item);
  });

  it("draws queued Archive and Delete only over the generation they target", () => {
    const created = "2026-11-10T00:00:00Z";
    const original = row("task", { created, archived: false });
    const restored = row("task", { created: "2026-11-15T00:00:00Z", archived: false });
    const archive = held("task", { aside: undefined, archived: true, end: { created, delete: false } });
    const deletion = held("task", { aside: undefined, end: { created, delete: true } });

    expect(overlayHeld([original], [archive])[0].archived).toBe(true);
    expect(overlayHeld([original], [deletion])).toEqual([]);
    expect(overlayHeld([restored], [archive])[0]).toBe(restored);
    expect(overlayHeld([restored], [deletion])[0]).toBe(restored);
    const aside = held("task", { created: restored.created, aside: true });
    expect(overlayHeld([restored], [aside, deletion])[0]).toMatchObject({ aside: true, archived: false });
  });

  it("is the same list with nothing held", () => {
    const items = [row("a")];
    expect(overlayHeld(items, [])).toBe(items);
  });
});

it("queues the original archive receipt after a lost connected reply", async () => {
  const end: SessionEnd = {
    sessionId: "session",
    created: "2026-12-08T00:00:00Z",
    delete: false,
    request: "12345678-1234-4321-8765-123456789abc",
  };
  vi.mocked(invoke).mockRejectedValueOnce("connection lost after archive").mockResolvedValueOnce(null);

  await expect(finishSessionEnd("paired", end, {})).rejects.toBe("connection lost after archive");
  await expect(holdSessionEnd("paired", end)).resolves.toBe("queued");

  expect(invoke).toHaveBeenNthCalledWith(1, "finish_held_session", end, "paired");
  expect(invoke).toHaveBeenNthCalledWith(2, "hold_session_end", { machine: "paired", ...end }, "local");
});

it("keeps post-archive cleanup gated when the host reconnects after queueing", async () => {
  const end: SessionEnd = {
    sessionId: "paired-task",
    created: "2026-11-10T00:00:00Z",
    delete: false,
    request: "12345678-1234-4321-8765-123456789abc",
  };
  let connected = false;
  vi.mocked(invoke).mockImplementationOnce(async (command) => {
    expect(command).toBe("hold_session_end");
    expect(connected).toBe(false);
    connected = true;
    return null as never;
  });

  const outcome = await holdSessionEnd("paired", end);
  expect(connected).toBe(true);
  const removeWorktree = vi.fn();
  afterFlagCommit(outcome, removeWorktree);
  expect(removeWorktree).not.toHaveBeenCalled();
  afterFlagCommit("committedCleanupUnverified", removeWorktree);
  expect(removeWorktree).not.toHaveBeenCalled();
  afterFlagCommit("committed", removeWorktree);
  expect(removeWorktree).not.toHaveBeenCalled();
  const archive = { created: end.created, request: end.request };
  afterFlagCommit({ archiveCleanup: archive }, removeWorktree);
  expect(removeWorktree).toHaveBeenCalledExactlyOnceWith(archive);
});

it("reads warnings on startup and reconnect without acknowledging them", async () => {
  const handlers = new Map<string, ServerEventCallback<unknown>>();
  vi.mocked(listen).mockImplementation(async (event, handle) => {
    handlers.set(event, handle as ServerEventCallback<unknown>);
    return () => { handlers.delete(event); };
  });
  const pending = [{ id: "first", message: "First held Delete kept its checkout." }];
  vi.mocked(invoke).mockClear().mockImplementation(async (command) => {
    if (command === "held_cleanup_warnings") return pending as never;
    return [] as never;
  });

  const warning = vi.fn();
  const close = onHeldEndRefused(warning);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("held_cleanup_warnings", {}, "local"));
  vi.mocked(invoke).mockClear();
  handlers.get("live_state")?.({ id: 1, event: "live_state", payload: {}, server: "local" });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("held_cleanup_warnings", {}, "local"));
  expect(warning).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalledWith("ack_held_cleanup_warnings", expect.anything(), "local");

  await dismissCleanupWarnings(["first"]);
  expect(invoke).toHaveBeenCalledWith("ack_held_cleanup_warnings", { ids: ["first"] }, "local");
  close();
});
