import { describe, expect, it, vi } from "vitest";

import { finishSessionEnd, holdSessionEnd, onHeldEndRefused, overlayHeld, type HeldFlag, type SessionEnd } from "@/lib/heldFlags";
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
    const out = overlayHeld([row("a", { aside: true })], [held("a", { aside: undefined, archived: true })]);
    expect(out[0]).toMatchObject({ archived: true, aside: true, modified: "2026-11-10T00:00:00Z" });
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
  await holdSessionEnd("paired", end);

  expect(invoke).toHaveBeenNthCalledWith(1, "finish_held_session", end, "paired");
  expect(invoke).toHaveBeenNthCalledWith(2, "hold_session_end", { machine: "paired", ...end }, "local");
});

it("delivers stored cleanup warnings on reopen and retries their acknowledgement after reconnect", async () => {
  const handlers = new Map<string, ServerEventCallback<unknown>>();
  vi.mocked(listen).mockImplementation(async (event, handle) => {
    handlers.set(event, handle as ServerEventCallback<unknown>);
    return () => { handlers.delete(event); };
  });
  const first = { id: "first", message: "First held Delete kept its checkout." };
  const second = { id: "second", message: "Second held Delete kept its checkout." };
  let pending = [first, second];
  let allowAck = false;
  vi.mocked(invoke).mockClear().mockImplementation(async (command) => {
    if (command === "held_cleanup_warnings") return pending as never;
    if (command === "ack_held_cleanup_warnings") {
      if (!allowAck) throw new Error("Acknowledgement lost");
      pending = [];
      return null as never;
    }
    return [] as never;
  });

  const warning = vi.fn();
  const close = onHeldEndRefused(warning);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("ack_held_cleanup_warnings", { ids: ["first", "second"] }, "local"));
  expect(warning).toHaveBeenCalledExactlyOnceWith(first.message + "\n" + second.message);
  allowAck = true;
  handlers.get("live_state")?.({ id: 1, event: "live_state", payload: {}, server: "local" });
  await vi.waitFor(() => expect(pending).toHaveLength(0));
  expect(warning).toHaveBeenCalledTimes(1);
  close();

  const arrivedWhileClosed = { id: "third", message: "Another held Delete kept its checkout." };
  pending = [arrivedWhileClosed];
  const reopened = vi.fn();
  const closeAgain = onHeldEndRefused(reopened);
  await vi.waitFor(() => expect(pending).toHaveLength(0));
  expect(reopened).toHaveBeenCalledExactlyOnceWith(arrivedWhileClosed.message);
  closeAgain();
});
