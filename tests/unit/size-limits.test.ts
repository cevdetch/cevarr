import { describe, expect, test } from "bun:test";
import { commonReason } from "../../src/core/releases/common-reason";
import { hasSizeLimit, NO_SIZE_LIMIT, normalizeSizeLimits, sizeRefusal } from "../../src/core/releases/size-limits";

const GB = 1024 ** 3;

const small = (size: string): string => `Too small: ${size} GB, at least 2.0 GB for 120 min`;

describe("size limits", () => {
  test.each<readonly [number, number | null, string | null]>([
    [2 * GB, 120, null],
    [8 * GB, 120, null],
    [1.9 * GB, 120, "Too small: 1.9 GB, at least 2.0 GB for 120 min"],
    [8.5 * GB, 120, "Too large: 8.5 GB, at most 8.0 GB for 120 min"],
    [0.3 * GB, 20, "Too small: 0.30 GB, at least 0.33 GB for 20 min"],
    [500 * GB, null, null],
    [500 * GB, 0, null],
    [0, 120, null],
  ])("%d bytes for %p min", (size, minutes, expected) => {
    expect(sizeRefusal({ size, minutes }, { smallest: 1, largest: 4 })).toBe(expected);
  });

  test("an empty side is no limit", () => {
    expect(sizeRefusal({ size: 1, minutes: 60 }, { smallest: null, largest: 4 })).toBeNull();
    expect(sizeRefusal({ size: 900 * GB, minutes: 60 }, { smallest: 1, largest: null })).toBeNull();
  });

  test("what is stored gives one entry per quality", () => {
    const read = normalizeSizeLimits([{ smallest: 1, largest: "4" }, null, { smallest: -1 }], 4);
    expect(read).toEqual([{ smallest: 1, largest: null }, NO_SIZE_LIMIT, NO_SIZE_LIMIT, NO_SIZE_LIMIT]);
    expect(hasSizeLimit(read)).toBe(true);
    expect(hasSizeLimit(normalizeSizeLimits("x", 2))).toBe(false);
  });

  test("releases of different wrong sizes count as one reason", () => {
    expect(commonReason(["Blocked", "Blocked", small("1.1"), small("1.2"), small("1.3"), null])).toBe(
      "Too small for the profile",
    );
    expect(commonReason([null])).toBeNull();
  });
});
