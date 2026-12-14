import { describe, expect, it } from "vitest";

import { halvingSteps, squareCrop, THUMB_MAX_PX, thumbPx } from "./thumbnail";

/// Decoded size of a picture, 4 bytes a pixel: what an `<img>` in a cell holds
/// for as long as the cell is mounted.
const decoded = (w: number, h: number) => w * h * 4;

describe("thumbPx", () => {
  it("sizes a panel cell at its display density", () => {
    // A 320px panel in six columns: a cell 53.33px across, twice over at retina.
    expect(thumbPx(320 / 6, 2)).toBe(107);
    expect(thumbPx(320 / 6, 1)).toBe(53);
  });

  it("never draws past the 128px step", () => {
    expect(thumbPx(320 / 6, 3)).toBe(THUMB_MAX_PX);
    expect(thumbPx(200, 2)).toBe(THUMB_MAX_PX);
  });

  it("falls back to one pixel for a box with no size", () => {
    expect(thumbPx(0, 2)).toBe(1);
    expect(thumbPx(Number.NaN, 2)).toBe(1);
    expect(thumbPx(24, 0)).toBe(24);
  });
});

describe("squareCrop", () => {
  it("crops a landscape screenshot to its middle square", () => {
    expect(squareCrop(2880, 1800)).toEqual({ x: 540, y: 0, side: 1800 });
  });

  it("crops a portrait phone screenshot the same way", () => {
    expect(squareCrop(390, 844)).toEqual({ x: 0, y: 227, side: 390 });
  });
});

describe("halvingSteps", () => {
  it("halves from the scratch size toward the target", () => {
    expect(halvingSteps(128, 48)).toEqual([64]);
    expect(halvingSteps(128, 24)).toEqual([64, 32]);
    expect(halvingSteps(128, 16)).toEqual([64, 32, 16]);
  });

  it("takes no step that overshoots a target near the scratch size", () => {
    expect(halvingSteps(128, 107)).toEqual([]);
    expect(halvingSteps(128, 128)).toEqual([]);
  });

  it("keeps every intermediate at or under the scratch size", () => {
    for (const step of halvingSteps(THUMB_MAX_PX, 1)) expect(step).toBeLessThanOrEqual(THUMB_MAX_PX);
  });
});

describe("decoded size before and after", () => {
  it("holds a few tens of kilobytes per cell where a full-size copy held megabytes", () => {
    const full = decoded(2880, 1800);
    const cell = thumbPx(320 / 6, 2);
    const thumb = decoded(cell, cell);
    // The numbers the panel carries: one screenshot, and a first screen of ten.
    expect(full).toBe(20_736_000);
    expect(thumb).toBeLessThan(50_000);
    expect(full * 10).toBeGreaterThan(200_000_000);
    expect(thumb * 10).toBeLessThan(500_000);
    expect(full / thumb).toBeGreaterThan(400);
  });
});
