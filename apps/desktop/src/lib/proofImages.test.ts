import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProofImages, type LoadedProof } from "./proofImages";

const picture = (src: string): LoadedProof => ({ src, fromFile: false, width: 10, height: 10 });

describe("proof image retention", () => {
  const release = vi.fn<(src: string) => void>();
  const pin = vi.fn((src: string) => () => release(src));
  let images: ProofImages;

  beforeEach(() => {
    vi.useFakeTimers();
    pin.mockClear();
    release.mockClear();
    images = new ProofImages(pin);
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("expires the idle picture after two minutes even when nobody looks it up", () => {
    const first = picture("first");
    images.keep("task", first);
    vi.advanceTimersByTime(119_999);
    expect(images.peek("task")).toBe(first);
    expect(release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(release).toHaveBeenCalledExactlyOnceWith("first");
    expect(images.peek("task")).toBeUndefined();
  });

  it("cancels the old expiry on remount and starts a fresh one on the next leave", () => {
    const first = picture("first");
    images.keep("task", first);
    vi.advanceTimersByTime(110_000);
    images.take("task", first);
    expect(release).toHaveBeenCalledExactlyOnceWith("first");
    expect(vi.getTimerCount()).toBe(0);
    images.keep("task", first);
    vi.advanceTimersByTime(119_999);
    expect(images.peek("task")).toBe(first);
    vi.advanceTimersByTime(1);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("leaves a newer retained picture alone when an older render claims its source", () => {
    const first = picture("first");
    const next = picture("next");
    images.keep("task", first);
    images.keep("task", next);
    images.take("task", first);
    expect(release).toHaveBeenCalledExactlyOnceWith("first");
    expect(images.peek("task")).toBe(next);
  });

  it("drops the oldest idle image under memory pressure and skips oversized images", () => {
    images = new ProofImages(pin, 800);
    const first = picture("first");
    const second = picture("second");
    const third = picture("third");
    images.keep("A", first);
    images.keep("B", second);
    images.keep("C", third);
    expect(images.peek("A")).toBeUndefined();
    expect(images.peek("B")).toBe(second);
    expect(images.peek("C")).toBe(third);
    expect(release).toHaveBeenCalledExactlyOnceWith("first");
    const oversized = { ...picture("data:image/png;base64,abc"), fromFile: true, height: 20 };
    images.keep("D", oversized);
    expect(images.peek("D")).toBeUndefined();
    expect(pin).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(2);
  });

  it("shares pending reads only within one owner and forgets failures", async () => {
    const load = vi.fn(async () => { throw Error("file unavailable"); });
    const readA = images.read("task A:/shot.png", load);
    const anotherA = images.read("task A:/shot.png", load);
    const failures = Promise.allSettled([readA, anotherA]);
    const readB = images.read("task B:/shot.png", async () => "B");
    expect(load).toHaveBeenCalledTimes(1);
    expect(await readB).toBe("B");
    expect((await failures).map((outcome) => outcome.status)).toEqual(["rejected", "rejected"]);
    expect(await images.read("task A:/shot.png", async () => "A")).toBe("A");
    expect(await images.read("task A:/shot.png", async () => "new A")).toBe("new A");
    expect(images.peek("task A:/shot.png")).toBeUndefined();
  });
});
