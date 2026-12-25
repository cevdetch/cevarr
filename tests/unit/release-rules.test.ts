import { describe, expect, test } from "bun:test";
import { LIBRARY_MODULES } from "../../src/core/libraries";
import { qualitiesFor, qualityName } from "../../src/core/releases/known-qualities";
import { parseQualityFor } from "../../src/core/releases/rules";

describe("rules of a library's media", () => {
  test.each(LIBRARY_MODULES)("reads back every quality %s knows", (module) => {
    const known = qualitiesFor(module, []);

    expect(known.length).toBeGreaterThan(0);
    expect(known.map((quality) => parseQualityFor(module, qualityName(quality)))).toEqual([
      ...known,
    ]);
  });
});
