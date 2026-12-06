import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/transport";
import { composerPrewarm } from "@/lib/prewarm";

vi.mock("@/lib/transport", () => ({ invoke: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("new task prewarming", () => {
  it("sends no draft text and reserves one ID until submit", () => {
    const composer = composerPrewarm("server://host/project", "host", "model");
    expect(invoke).not.toHaveBeenCalled();
    composer.activity();
    composer.activity();
    const lease = composer.submit()!;
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      "prewarm_fx", { id: lease.id, cwd: "server://host/project", model: "model" }, "host", expect.any(AbortSignal),
    );
    const signal = vi.mocked(invoke).mock.calls[0][3]!;
    composer.cancel();
    vi.advanceTimersByTime(60_000);
    expect(signal.aborted).toBe(false);
    expect(composer.submit()).toBeUndefined();
    lease.cancel();
    expect(signal.aborted).toBe(true);
  });

  it("cancels the original host and selection when the composer moves", () => {
    const before = composerPrewarm("/work", "first", "model");
    const after = composerPrewarm("/work", "second", "other-model");
    before.activity();
    before.cancel();
    after.activity();
    const [old, current] = vi.mocked(invoke).mock.calls;
    expect(old[3]?.aborted).toBe(true);
    expect(current[2]).toBe("second");
    expect(current[1]?.model).toBe("other-model");
    expect(current[3]?.aborted).toBe(false);
    after.cancel();
  });

  it("renews during continued activity and cancels after idle", () => {
    const composer = composerPrewarm("/work", "host", "model");
    composer.activity();
    vi.advanceTimersByTime(25_000);
    composer.activity();
    vi.advanceTimersByTime(25_000);
    composer.activity();
    const [old, current] = vi.mocked(invoke).mock.calls;
    expect(old[3]?.aborted).toBe(true);
    expect(current[1]?.id).not.toBe(old[1]?.id);
    vi.advanceTimersByTime(30_000);
    expect(current[3]?.aborted).toBe(true);
    expect(composer.submit()).toBeUndefined();
  });

  it("leaves submit on the cold path when the server declines", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("unknown command");
    const composer = composerPrewarm("/work", "host", "model");
    composer.activity();
    await Promise.resolve();
    await Promise.resolve();
    composer.activity();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(composer.submit()).toBeUndefined();
  });
});
